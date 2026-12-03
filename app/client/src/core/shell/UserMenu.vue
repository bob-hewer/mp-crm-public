<script setup lang="ts">
import { fieldTextForLocale, translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, inject, ref } from 'vue';
import { layoutEditorPort } from '@core/runtime/ports';
import ConfirmDialog from '@core/ui/ConfirmDialog.vue';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import type { DropdownMenuItem } from '@nuxt/ui';
import UButton from '@nuxt/ui/components/Button.vue';
import ImageValue from '@core/fields/views/ImageValue.vue';
import ColorPalette from '@core/ui/ColorPalette.vue';
import { useLayoutEditorMode } from './use-layout-editor-mode';
import { useSession } from '@core/auth/use-session';
import { usePreferences } from '@core/preferences/use-preferences';
import { useNotifications } from '@core/ui/use-notifications';
import { routeNames } from '@core/routing/routes';
import type { Preferences } from '@core/preferences/contracts';
const uiText = useUiText();
const props = defineProps<{ layoutEditorAvailable?: boolean }>();
const layoutMode = useLayoutEditorMode();
const editor = inject(layoutEditorPort, undefined);
const confirmExit = ref(false);
const session = useSession();
const preferences = usePreferences();
const notices = useNotifications();
const busy = preferences.writer.saving;
const name = computed(() =>
  String(
    session.user.value?.values['displayName'] ??
      fieldTextForLocale(preferences.values.value.language, 'user'),
  ),
);
async function save(patch: Partial<Preferences>) {
  preferences.writer.patch(patch);
  if (!(await preferences.writer.flush()) && preferences.writer.error.value)
    notices.error(preferences.writer.error.value);
}
const items = computed<DropdownMenuItem[][]>(() => [
  [
    { label: name.value, type: 'label' as const },
    { label: translateUi('profile'), icon: 'i-tabler-user', to: { name: routeNames.profile } },
  ],
  [
    {
      label: translateUi('theme'),
      icon: 'i-tabler-palette',
      children: (['system', 'light', 'dark'] as const).map((theme, index) => ({
        label: [translateUi('shellUseSystemSetting'), translateUi('light'), translateUi('dark')][
          index
        ],
        type: 'checkbox' as const,
        checked: preferences.values.value.theme === theme,
        disabled: busy.value || !preferences.data.value,
        onSelect: () => save({ theme }),
      })),
    },
    {
      label: translateUi('shellAccentColor'),
      icon: 'i-tabler-color-swatch',
      children: [{ type: 'label' as const, slot: 'palette' as const }],
      ui: { content: 'w-96 max-w-[calc(100vw-16px)]' },
    },
    ...(props.layoutEditorAvailable
      ? [
          {
            label: layoutMode.value
              ? translateUi('shellLeaveLayoutEditor')
              : translateUi('shellEditLayout'),
            disabled: editor?.busy(),
            icon: 'i-tabler-layout-dashboard',
            onSelect: () => {
              if (layoutMode.value && editor?.hasChanges()) confirmExit.value = true;
              else layoutMode.value = !layoutMode.value;
            },
          },
        ]
      : []),
  ],
  [
    {
      label: translateUi('logout'),
      icon: 'i-tabler-logout',
      onSelect: () => session.coordinator.logout(),
    },
  ],
]);
</script>
<template>
  <UDropdownMenu :items="items" :content="{ align: 'end' }">
    <UButton
      color="neutral"
      variant="soft"
      class="size-7 justify-center rounded-full p-0 text-xs"
      :aria-label="uiText('shellUserMenuValue1', name)"
      ><ImageValue
        :value="session.user.value?.values['recordImage']"
        object-key="User"
        :title="name"
    /></UButton>
    <template #palette>
      <fieldset
        :disabled="!preferences.data.value"
        class="min-w-0 p-2 font-normal"
        :aria-label="uiText('shellAccentColor')"
        @keydown="$event.key !== 'Escape' && $event.stopPropagation()"
      >
        <ColorPalette
          :model-value="preferences.values.value.accentColor"
          @update:model-value="save({ accentColor: $event })"
        />
      </fieldset>
    </template>
  </UDropdownMenu>
  <ConfirmDialog
    v-if="confirmExit"
    v-model:open="confirmExit"
    :title="uiText('shellDiscardUnsavedLayoutChanges')"
    :confirm-label="uiText('shellDiscardChanges')"
    :cancel-label="uiText('shellStayInEditor')"
    @confirm="
      confirmExit = false;
      layoutMode = false;
    "
  />
</template>
