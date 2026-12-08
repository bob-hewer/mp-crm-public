<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { accentHighlight } from '@core/ui/accent-highlight';
import { mobileRightSwipe } from '@core/ui/mobile-right-swipe';
import {
  computed,
  defineAsyncComponent,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
  nextTick,
  provide,
  watchEffect,
} from 'vue';
import AppHeader from './AppHeader.vue';
import SidePane from './SidePane.vue';
import { provideBreadcrumbs } from './breadcrumb-context';
import { RouterLink, RouterView, useRoute } from 'vue-router';
import UButton from '@nuxt/ui/components/Button.vue';
import UTextarea from '@nuxt/ui/components/Textarea.vue';
import RecordCardHeader from '@core/records/views/RecordCardHeader.vue';
import { useSession } from '@core/auth/use-session';
import { useLabels } from '@core/i18n/use-labels';
import {
  namedRoute,
  routeNames,
  tasksRoute,
  trashRoute,
  trashScope,
  isTaskWorkspaceObject,
  workspaceIdentity,
} from '@core/routing/routes';
import { installDragFeedback } from '@core/ui/drag-feedback';
import { useAppearance } from '@core/preferences/use-appearance';
import { usePreferences } from '@core/preferences/use-preferences';
import { provideMobileLayout } from '@core/layouts/use-mobile-layout';
import { cardShellSettings } from './card-shell-settings';
import { recordDimensions } from '@core/layouts/record-dimensions';
import './card-shell.css';
import PreferencesSaveStatus from '@core/preferences/PreferencesSaveStatus.vue';
import { useShellUi } from './ui-state';
import PanelWidthHandle from '@core/ui/PanelWidthHandle.vue';
import SidebarNavigation from './SidebarNavigation.vue';
import TasksNavigation from './TasksNavigation.vue';
import SettingsNavigation from './SettingsNavigation.vue';
import TrashNavigation from './TrashNavigation.vue';
import ShellModeSwitch from './ShellModeSwitch.vue';
import AppVersion from '@core/ui/AppVersion.vue';
import SettingsShell from './SettingsShell.vue';
import { reservationReleasePort } from '@core/resources/release-future-reservations';
import ReservationReleaseDialog from '@core/ui/ConfirmDialog.vue';
import { pipelineInputsPort } from '@core/pipelines/pipeline-inputs';
import { requireInjection } from '@core/runtime/injection';
const TaskSchedulePreview = defineAsyncComponent(
  () => import('@core/records/views/TaskSchedulePreview.vue'),
);
import { taskSchedulesPort } from '@core/records/task-schedules';
const uiText = useUiText();
const schedules = requireInjection(taskSchedulesPort);
onBeforeUnmount(() => schedules.cancelAll());
const PipelineInputsDialog = defineAsyncComponent(
  () => import('@core/pipelines/PipelineInputsDialog.vue'),
);
const reservationRelease = requireInjection(reservationReleasePort);
onBeforeUnmount(() => reservationRelease.cancelAll());
const pipelineInputs = requireInjection(pipelineInputsPort);
onBeforeUnmount(() => pipelineInputs.cancelAll());

const auth = useSession();
const canOpenCrm = computed(() => auth.administrativeAccess('crm'));
const hasTasks = computed(() => auth.administrativeAccess('tasks'));
watch([canOpenCrm, hasTasks], ([crm, tasks], [previousCrm, previousTasks]) => {
  if (auth.authenticated.value && ((previousCrm && !crm) || (previousTasks && !tasks)))
    window.location.reload();
});
const ui = useShellUi();
const preferences = usePreferences();
const mobile = provideMobileLayout(() => preferences.values.value.interfaceMode);
let menuSwipe: { id: number; x: number; y: number } | undefined;
function startMenuSwipe(event: TouchEvent) {
  menuSwipe = undefined;
  if (!mobile.value || ui.mobileMenu || event.touches.length !== 1) return;
  const target = event.target;
  if (!(target instanceof Element) || !target.closest('#main-content')) return;
  if (
    target.closest(
      '.kanban-board, .board-tabs__scroll, input, textarea, select, [contenteditable="true"]',
    )
  )
    return;
  // A record handles its own swipe-back through the close guard; never open navigation behind it.
  if (document.querySelector('[data-mobile-card-active="true"], .docked-record-pane--mobile'))
    return;
  const touch = event.touches[0];
  if (touch) menuSwipe = { id: touch.identifier, x: touch.clientX, y: touch.clientY };
}
function finishMenuSwipe(event: TouchEvent) {
  const current = menuSwipe;
  menuSwipe = undefined;
  if (!current || !mobile.value) return;
  const touch = [...event.changedTouches].find((item) => item.identifier === current.id);
  if (touch && mobileRightSwipe(current, { x: touch.clientX, y: touch.clientY }))
    ui.mobileMenu = true;
}
onMounted(() => {
  window.addEventListener('touchstart', startMenuSwipe, { passive: true });
  window.addEventListener('touchend', finishMenuSwipe, { passive: true });
  window.addEventListener('touchcancel', clearMenuSwipe);
});
function clearMenuSwipe() {
  menuSwipe = undefined;
}
onBeforeUnmount(() => {
  window.removeEventListener('touchstart', startMenuSwipe);
  window.removeEventListener('touchend', finishMenuSwipe);
  window.removeEventListener('touchcancel', clearMenuSwipe);
});
const cardWidths = computed(
  () =>
    preferences.values.value.cardWidths ?? {
      standard: recordDimensions.compactDefault,
      full: recordDimensions.fullDefault,
    },
);
const expandedCards = ref(new Set<symbol>());
provide(cardShellSettings, {
  widths: cardWidths,
  resize(full, width) {
    const key = full ? 'full' : 'standard';
    const minimum = full ? recordDimensions.fullMinimum : recordDimensions.compactMinimum;
    // Viewport adaptation does not overwrite the user's desktop preference.
    if (width < minimum) return;
    preferences.writer.patch({
      cardWidths: {
        ...cardWidths.value,
        [key]: Math.min(full ? 8192 : 4096, Math.round(width)),
      },
    });
  },
  expanded(token, active) {
    const cards = new Set(expandedCards.value);
    if (active) cards.add(token);
    else cards.delete(token);
    expandedCards.value = cards;
  },
});
watchEffect(() => {
  document.documentElement.dataset['interface'] = mobile.value ? 'mobile' : 'desktop';
});
const labels = useLabels();
const route = useRoute();
const storedWidth = Number(localStorage.getItem('mp-crm.sidebar.width'));
const sidebarWidth = ref(storedWidth >= 176 && storedWidth <= 480 ? storedWidth : 232);
const viewportWidth = ref(window.innerWidth);
function viewportResized() {
  viewportWidth.value = window.innerWidth;
}
onMounted(() => window.addEventListener('resize', viewportResized));
onBeforeUnmount(() => window.removeEventListener('resize', viewportResized));
const collapsedForCard = computed(
  () =>
    !mobile.value &&
    expandedCards.value.size > 0 &&
    viewportWidth.value < recordDimensions.fullMinimum + 10 + sidebarWidth.value,
);
watchEffect(() => {
  document.documentElement.style.setProperty(
    '--card-nav-width',
    `${mobile.value || collapsedForCard.value || viewportWidth.value < 1024 ? 0 : sidebarWidth.value}px`,
  );
});
watch(sidebarWidth, (width) => localStorage.setItem('mp-crm.sidebar.width', String(width)), {
  flush: 'post',
});
provideBreadcrumbs();
useAppearance();
const dashboard = namedRoute(routeNames.dashboard);
const tasksActive = computed(
  () =>
    route.name === routeNames.tasks ||
    ([routeNames.records, routeNames.recordCreate, routeNames.recordDetail].some(
      (name) => name === route.name,
    ) &&
      isTaskWorkspaceObject(String(route.params['objectKey'] ?? ''))),
);
const trashActive = computed(
  () => route.name === routeNames.trash || route.name === routeNames.tasksTrash,
);
const settingsRouteNames = new Set<string>([
  routeNames.settings,
  routeNames.generalSettings,
  routeNames.profile,
  routeNames.preferences,
]);
const settingsActive = computed(
  () =>
    settingsRouteNames.has(String(route.name ?? '')) ||
    route.matched.some((item) => item.meta['admin'] === true),
);
const mode = computed(() =>
  settingsActive.value
    ? 'settings'
    : trashActive.value
      ? 'trash'
      : tasksActive.value
        ? 'tasks'
        : 'crm',
);
const modeTitle = computed(() =>
  labels.t(
    { settings: 'settings', trash: 'trash', tasks: 'tasksWorkspace', crm: 'crmWorkspace' }[
      mode.value
    ],
  ),
);
const crmLocation = ref<string | typeof dashboard>(dashboard);
const taskLocation = ref<string | ReturnType<typeof tasksRoute>>(tasksRoute());
const trashLocation = ref<string | ReturnType<typeof trashRoute>>(trashRoute());
const settingsLocation = ref<string | typeof dashboard>(namedRoute(routeNames.settings));
watch(
  () => route.fullPath,
  (location) => {
    if (settingsActive.value) settingsLocation.value = location;
    else if (trashActive.value) trashLocation.value = location;
    else if (tasksActive.value) taskLocation.value = location;
    else crmLocation.value = location;
  },
  { immediate: true },
);

const chatWidth = ref<number>();
const chatTransition = ref('record-switch');
watch(
  () => ui.chatOpen,
  (open) => {
    chatTransition.value = open ? 'record-switch' : 'record-switch-back';
  },
  { flush: 'sync' },
);
let disposeDragFeedback: (() => void) | undefined;

const layoutEditorAllowed = computed(
  () => (canOpenCrm.value || hasTasks.value) && auth.administrativeAccess('settings', 'write'),
);
const layoutEditorAvailable = computed(
  () => !settingsActive.value && !trashActive.value && layoutEditorAllowed.value,
);
watch(layoutEditorAllowed, (available) => {
  if (!available) ui.layoutEditorMode = false;
});

const scrollTimers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();
function showScrollbar(event: Event) {
  if (!(event.target instanceof HTMLElement)) return;
  const element = event.target;
  clearTimeout(scrollTimers.get(element));
  element.classList.add('is-scrolling');
  scrollTimers.set(
    element,
    setTimeout(() => {
      element.classList.remove('is-scrolling');
      scrollTimers.delete(element);
    }, 700),
  );
}
onBeforeUnmount(() => {
  for (const timer of scrollTimers.values()) clearTimeout(timer);
});
watch(
  () => [route.params['recordId'], route.query['record']],
  () => {
    ui.chatOpen = false;
  },
);
onMounted(() => {
  disposeDragFeedback = installDragFeedback();
});
onBeforeUnmount(() => disposeDragFeedback?.());

watch(
  () => route.fullPath,
  async (_path, _previous, onCleanup) => {
    let observer: MutationObserver | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    onCleanup(() => {
      disposed = true;
      observer?.disconnect();
      clearTimeout(timeout);
    });
    await nextTick();
    if (disposed) return;
    const id = route.hash.slice(1);
    if (!id) return;
    const highlight = () => {
      const element = document.getElementById(id);
      if (!element) return false;
      element.scrollIntoView({ behavior: 'smooth', block: 'center' });
      accentHighlight(element.closest<HTMLElement>('.field, .choice-group') ?? element);
      return true;
    };
    if (highlight()) return;
    observer = new MutationObserver(() => {
      if (highlight()) {
        observer?.disconnect();
        clearTimeout(timeout);
      }
    });
    observer.observe(document.getElementById('main-content')!, { subtree: true, childList: true });
    timeout = setTimeout(() => observer?.disconnect(), 5000);
  },
  { immediate: true },
);
</script>

<template>
  <div
    class="min-h-screen bg-background text-foreground"
    :class="{ 'app-shell--mobile': mobile, 'app-shell--collapsed': collapsedForCard }"
    :style="{ '--nav-width': sidebarWidth + 'px' }"
  >
    <a
      class="fixed left-3 top-3 z-[100] -translate-y-24 rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground transition-transform focus:translate-y-0"
      href="#main-content"
    >
      {{ uiText('shellSkipToMainContent') }}
    </a>

    <UButton
      v-if="ui.mobileMenu"
      color="neutral"
      variant="ghost"
      class="app-navigation-overlay fixed inset-0 z-40 h-auto w-auto rounded-none bg-black/45 p-0 hover:bg-black/45"
      :aria-label="uiText('shellCloseMenu')"
      @click="ui.closeMenu"
    />

    <aside
      class="app-sidebar fixed inset-y-0 left-0 z-50 flex w-[var(--nav-width)] flex-col justify-between border-r border-border bg-card dark:bg-muted px-2.5 pb-2.5 pt-3.5 text-foreground transition-transform duration-150 lg:translate-x-0"
      :class="ui.mobileMenu ? 'translate-x-0' : '-translate-x-full'"
    >
      <div class="flex min-h-0 flex-1 flex-col">
        <RouterLink
          class="ml-[7px] flex min-h-8 w-fit items-center gap-2 text-[13px] font-semibold tracking-[0.08em] text-foreground"
          :to="
            settingsActive
              ? namedRoute(routeNames.settings)
              : trashActive
                ? trashRoute()
                : tasksActive
                  ? tasksRoute()
                  : canOpenCrm
                    ? dashboard
                    : namedRoute(routeNames.profile)
          "
          @click="ui.closeMenu"
        >
          <span
            class="grid size-[26px] place-items-center rounded-[5px] bg-primary text-[9px] font-extrabold tracking-normal text-primary-foreground"
            >{{ uiText('appShort') }}</span
          >
          <span>{{ modeTitle }}</span>
        </RouterLink>
        <SettingsNavigation
          v-if="settingsActive"
          class="mt-5 min-h-0 flex-1"
          @navigate="ui.closeMenu"
        />
        <TrashNavigation
          v-else-if="trashActive"
          :scope="trashScope(route.query['scope'])"
          :crm="canOpenCrm"
          :tasks="hasTasks"
          class="mt-5 min-h-0 flex-1"
          @navigate="ui.closeMenu"
        />
        <TasksNavigation
          v-else-if="hasTasks && (tasksActive || !canOpenCrm)"
          class="mt-5 min-h-0 flex-1"
          @navigate="ui.closeMenu"
        />
        <SidebarNavigation
          v-else-if="canOpenCrm"
          class="mt-5 min-h-0 flex-1"
          @navigate="ui.closeMenu"
        />
      </div>

      <div v-if="!mobile">
        <ShellModeSwitch
          class="mt-3"
          :active="mode"
          :crm="canOpenCrm ? crmLocation : undefined"
          :tasks="hasTasks ? taskLocation : undefined"
          :trash="canOpenCrm || hasTasks ? trashLocation : undefined"
          :settings="settingsLocation"
          @navigate="ui.closeMenu"
        />
        <AppVersion class="px-2 pb-1 pt-1.5" />
      </div>
      <PanelWidthHandle
        v-model="sidebarWidth"
        class="hidden lg:block"
        :min="176"
        :max="480"
        :label="uiText('shellMainMenuWidth')"
      />
    </aside>

    <ShellModeSwitch
      v-if="mobile"
      mobile
      class="app-mobile-modes"
      :active="mode"
      :crm="canOpenCrm ? crmLocation : undefined"
      :tasks="hasTasks ? taskLocation : undefined"
      :trash="canOpenCrm || hasTasks ? trashLocation : undefined"
      :settings="settingsLocation"
      @navigate="ui.closeMenu"
    />

    <main id="main-content" class="app-main isolate lg:pl-[var(--nav-width)]" tabindex="-1">
      <AppHeader
        :collapsed-navigation="mobile || collapsedForCard"
        :layout-editor-available="layoutEditorAvailable"
        @chat="ui.chatOpen = !ui.chatOpen"
      />
      <div class="app-body" @scroll.capture="showScrollbar">
        <div class="app-content">
          <component :is="settingsActive ? SettingsShell : 'div'">
            <RouterView v-slot="{ Component, route: currentRoute }">
              <component
                :is="Component"
                :key="`${auth.user.value?.id ?? 'anonymous'}:${workspaceIdentity(currentRoute)}`"
              />
            </RouterView>
          </component>
        </div>
        <Teleport :to="ui.panelHost ?? 'body'" :disabled="!ui.panelHost">
          <Transition :name="ui.panelHost ? chatTransition : 'side-pane'" :duration="260">
            <SidePane
              v-if="ui.chatOpen"
              :label="uiText('shellChat')"
              :class="{ 'shell-chat-overlay': ui.panelHost && ui.panelFull }"
              :width="ui.panelHost ? ui.panelWidth : chatWidth"
              @resize="ui.panelHost ? (ui.panelWidth = $event) : (chatWidth = $event)"
            >
              <RecordCardHeader
                :show-mode="false"
                :close-label="uiText('shellCloseChat')"
                @close="ui.chatOpen = false"
              >
                <template #tools
                  ><h2 class="font-semibold">{{ uiText('shellChat') }}</h2></template
                >
              </RecordCardHeader>
              <div class="chat-pane-messages p-3 text-sm text-muted">
                {{ uiText('shellMessagesWillAppearHere') }}
              </div>
              <div class="chat-pane-composer">
                <UTextarea
                  disabled
                  size="sm"
                  class="w-full"
                  :aria-label="uiText('shellMessage')"
                  :placeholder="uiText('shellChatIsCurrentlyUnavailable')"
                  :rows="2"
                />
              </div>
            </SidePane>
          </Transition>
        </Teleport>
      </div>
    </main>
    <TaskSchedulePreview v-if="schedules.prompt.value" />
    <ReservationReleaseDialog
      v-if="reservationRelease.current.value"
      open
      :title="uiText('shellReleaseFutureBookings')"
      :description="uiText('shellThisTaskHasFutureBookingsCompletingIt')"
      :confirm-label="uiText('shellReleaseBookingsAndComplete')"
      @confirm="reservationRelease.current.value?.resolve(true)"
      @update:open="!$event && reservationRelease.current.value?.resolve(false)"
    />
    <PipelineInputsDialog v-if="pipelineInputs.current.value" />
    <PreferencesSaveStatus />
  </div>
</template>
<style scoped>
.shell-chat-overlay {
  position: absolute;
  inset-block: 0;
  right: 0;
  z-index: 100;
}
</style>
