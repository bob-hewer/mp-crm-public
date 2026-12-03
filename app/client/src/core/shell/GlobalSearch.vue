<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref, shallowRef, watch, onScopeDispose, nextTick, useId } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { RouterLink, useRouter, type RouteLocationRaw } from 'vue-router';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UPopover from '@nuxt/ui/components/Popover.vue';
import { requireInjection } from '@core/runtime/injection';
import { metadataPort, recordsPort, menuPort } from '@core/runtime/ports';
import { useSession } from '@core/auth/use-session';
import { routeCapability } from '@core/auth/contracts';
import { useLabels } from '@core/i18n/use-labels';
import { recordOpenRoute, routeNames } from '@core/routing/routes';
import { recordTitle } from '@core/records/record-title';
import ErrorState from '@core/ui/ErrorState.vue';
const uiText = useUiText();
const expanded = defineModel<boolean>({ default: false });
const input = ref('');
const term = ref('');
const popup = ref(false);
const root = ref<HTMLElement>();
const resultsRoot = ref<HTMLElement>();
const router = useRouter();
const listId = useId();
const selected = ref(-1);
function interactOutside(event: CustomEvent<{ originalEvent: Event }>) {
  const target = event.detail.originalEvent.target;
  if (target instanceof Node && root.value?.contains(target)) event.preventDefault();
  else close();
}
async function toggle() {
  if (expanded.value) return close();
  expanded.value = true;
  await nextTick();
  root.value?.querySelector('input')?.focus();
}
async function focusout() {
  await nextTick();
  const active = document.activeElement;
  if (!root.value?.contains(active) && !resultsRoot.value?.contains(active)) close();
}
const metadata = requireInjection(metadataPort);
const records = requireInjection(recordsPort);
const contributions = requireInjection(menuPort);
const session = useSession();
const labels = useLabels();
let timer: ReturnType<typeof setTimeout> | undefined;
watch(input, (value) => {
  selected.value = -1;
  clearTimeout(timer);
  popup.value = expanded.value;
  timer = setTimeout(() => {
    term.value = value.trim();
  }, 250);
});
onScopeDispose(() => clearTimeout(timer));
const catalogue = useQuery({
  queryKey: ['metadata', 'catalogue'],
  queryFn: ({ signal }) => metadata.catalogue(signal),
  enabled: expanded,
});
type SearchItem = { label: string; description: string; to: RouteLocationRaw; id: string };
type SearchResult = { items: SearchItem[]; failures: { objectKey: string; error: unknown }[] };
const searchKey = computed(() =>
  JSON.stringify([term.value, catalogue.data.value?.policyRevision]),
);
const progress = shallowRef<{ key: string; data: SearchResult }>();
const results = useQuery({
  queryKey: computed(() => ['global-search', term.value, catalogue.data.value?.policyRevision]),
  enabled: computed(() => expanded.value && term.value.length >= 2 && !!catalogue.data.value),
  queryFn: async ({ signal }) => {
    // System identity objects use their own management surfaces, not the records API.
    const objects =
      catalogue.data.value?.objects.filter(
        (object) => object.persistence === 'physical' && object.actions['read'],
      ) ?? [];
    const key = searchKey.value;
    const search = term.value;
    const data: SearchResult = { items: [], failures: [] };
    const publish = () => {
      progress.value = { key, data: { items: [...data.items], failures: [...data.failures] } };
    };
    publish();
    let next = 0;
    async function worker() {
      while (next < objects.length) {
        signal.throwIfAborted();
        const object = objects[next++]!;
        try {
          const page = await records.query(object.key, { search, limit: 5, offset: 0 }, signal);
          signal.throwIfAborted();
          data.items.push(
            ...page.items.map((record) => ({
              label: recordTitle(record, object.titleField),
              description: labels.entity(object.key, true),
              to: recordOpenRoute(object.key, record.id, 'search'),
              id: `${object.key}:${record.id}`,
            })),
          );
        } catch (error) {
          signal.throwIfAborted();
          data.failures.push({ objectKey: object.key, error });
        }
        publish();
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, objects.length) }, worker));
    return data;
  },
});
const visibleResults = computed(() =>
  results.isFetching.value && progress.value?.key === searchKey.value
    ? progress.value.data
    : results.data.value,
);
const settings = computed(() => {
  const entries = [
    { label: labels.t('profile'), to: { name: routeNames.profile, hash: '#settings-content' } },
    ...['theme', 'accent', 'language', 'timeZone'].map((key) => ({
      label: key === 'accent' ? labels.t('shellAccentColor') : labels.t(key),
      to: { name: routeNames.preferences, hash: `#${key}` },
    })),
    ...contributions
      .filter(
        (item) =>
          item.admin &&
          session.administrativeAccess(
            routeCapability(
              typeof item.to === 'object' && 'name' in item.to ? item.to.name : undefined,
            ),
          ),
      )
      .map((item) => ({
        label: labels.t(item.labelKey),
        to: typeof item.to === 'object' ? { ...item.to, hash: '#settings-content' } : item.to,
      })),
  ];
  return term.value.length < 2
    ? []
    : entries.filter((item) =>
        item.label.toLocaleLowerCase().includes(term.value.toLocaleLowerCase()),
      );
});
const matches = computed(() => [...settings.value, ...(visibleResults.value?.items ?? [])]);
const waiting = computed(() => input.value.trim() !== term.value);
async function choose(to: RouteLocationRaw) {
  await router.push(to);
  close();
}
function keydown(event: KeyboardEvent) {
  if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key) || event.isComposing) return;
  if (!matches.value.length || waiting.value) return;
  event.preventDefault();
  if (event.key === 'Enter') {
    const item = matches.value[Math.max(0, selected.value)];
    if (item) void choose(item.to);
  } else {
    selected.value =
      selected.value < 0
        ? event.key === 'ArrowDown'
          ? 0
          : matches.value.length - 1
        : (selected.value + (event.key === 'ArrowDown' ? 1 : -1) + matches.value.length) %
          matches.value.length;
    void nextTick(() =>
      document.getElementById(`${listId}-${selected.value}`)?.scrollIntoView({ block: 'nearest' }),
    );
  }
}
function close() {
  popup.value = false;
  expanded.value = false;
  input.value = '';
  term.value = '';
}
</script>
<template>
  <div
    ref="root"
    class="global-search"
    :class="{ 'global-search--open': expanded }"
    @keydown.esc="close"
    @keydown="keydown"
    @focusout="focusout"
  >
    <UPopover
      :open="popup"
      :content="{
        align: 'end',
        sideOffset: 8,
        onOpenAutoFocus: (event: Event) => event.preventDefault(),
        onCloseAutoFocus: (event: Event) => event.preventDefault(),
        onInteractOutside: interactOutside,
      }"
    >
      <template #anchor>
        <div class="flex items-center min-w-0 w-full">
          <UInput
            v-if="expanded"
            v-model="input"
            type="search"
            icon="i-tabler-search"
            maxlength="200"
            :aria-label="uiText('shellGlobalSearch')"
            role="combobox"
            :aria-expanded="popup"
            :aria-controls="listId"
            :aria-activedescendant="selected >= 0 ? `${listId}-${selected}` : undefined"
            :placeholder="uiText('shellRecordsFieldValuesSettings')"
            class="min-w-0 flex-1"
            size="sm"
            @focus="popup = true"
          />
          <UButton
            v-else
            icon="i-tabler-search"
            color="neutral"
            variant="ghost"
            size="sm"
            :aria-label="uiText('shellOpenGlobalSearch')"
            @click.stop="toggle"
          />
        </div>
      </template>
      <template #content>
        <div
          ref="resultsRoot"
          :id="listId"
          role="listbox"
          @keydown="keydown"
          @focusout="focusout"
          class="w-[min(480px,calc(100vw-24px))] max-h-[65dvh] overflow-auto p-2"
          :aria-label="uiText('shellGlobalSearchResults')"
        >
          <p v-if="term.length < 2" class="p-3 text-sm text-muted">
            {{ uiText('shellEnterAtLeastTwoCharacters') }}
          </p>
          <p v-else-if="waiting" role="status" class="p-3 text-sm">{{ uiText('shellSearch') }}</p>
          <template v-else>
            <p v-if="results.isFetching.value" role="status" class="p-3 text-sm">
              {{ uiText('shellSearch') }}
            </p>
            <ErrorState
              v-if="catalogue.error.value || results.error.value"
              :error="catalogue.error.value ?? results.error.value"
              @retry="results.refetch()"
            />
            <ErrorState
              v-for="failure in visibleResults?.failures"
              :key="failure.objectKey"
              :error="failure.error"
            />
            <p v-if="settings.length" class="px-2 py-1 text-xs text-muted">
              {{ uiText('settings') }}
            </p>
            <RouterLink
              v-for="(item, index) in settings"
              :key="item.label"
              :to="item.to"
              class="block rounded px-3 py-2 text-sm hover:bg-elevated focus:bg-elevated"
              :id="`${listId}-${index}`"
              role="option"
              :aria-selected="selected === index"
              :class="{ 'bg-elevated': selected === index }"
              @pointerdown.prevent
              @focus="selected = index"
              @click.prevent="choose(item.to)"
              >{{ item.label }}</RouterLink
            >
            <p v-if="visibleResults?.items.length" class="px-2 py-1 text-xs text-muted">
              {{ uiText('shellRecordsUpTo5MatchesPerObject') }}
            </p>
            <RouterLink
              v-for="(item, index) in visibleResults?.items ?? []"
              :key="item.id"
              :to="item.to"
              class="block rounded px-3 py-2 text-sm hover:bg-elevated focus:bg-elevated"
              :id="`${listId}-${settings.length + index}`"
              role="option"
              :aria-selected="selected === settings.length + index"
              :class="{ 'bg-elevated': selected === settings.length + index }"
              @pointerdown.prevent
              @focus="selected = settings.length + index"
              @click.prevent="choose(item.to)"
              ><span class="block truncate">{{ item.label }}</span
              ><small class="text-muted">{{ item.description }}</small></RouterLink
            >
            <p
              v-if="!results.isFetching.value && !settings.length && !visibleResults?.items.length"
              class="p-3 text-sm text-muted"
            >
              {{ uiText('shellNoMatchesFound') }}
            </p>
          </template>
        </div>
      </template>
    </UPopover>
  </div>
</template>
