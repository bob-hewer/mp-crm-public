<script setup lang="ts">
import FieldTheme from '@core/fields/FieldTheme.vue';
import { translateUi, useUiText } from '@core/i18n/ui-text';

import { sectionHasTitle } from '@core/layouts/widget-layout';
import {
  useRelatedDisplayFields,
  useRelatedDisplayRecords,
} from '@core/relations/related-display-fields';
import CardProjectionField from '@core/relations/views/CardProjectionField.vue';
import { selectCardVariant } from '@core/layouts/card-layout';
import { layoutFields } from '@core/layouts/contracts';
import { blocksCachedData } from '@core/http/errors';
import { layoutEditorPort } from '@core/runtime/ports';
import { taskFixedFields, taskScopedLayout } from '@core/layouts/task-field-scopes';
import { useMobileLayout } from '@core/layouts/use-mobile-layout';
import RecordSectionSummary from './RecordSectionSummary.vue';
import RecordActionBar from './RecordActionBar.vue';
import RecordCard from './RecordCard.vue';
import { useRecordPreferences } from '@core/preferences/use-record-preferences';
import { fieldRuleState } from '@core/filters/field-rules';
import { recordFieldValues } from '@core/layouts/record-layout';
import type { FieldDescriptor } from '@core/metadata/contracts';
import RecordWorkspaceSkeleton from './RecordWorkspaceSkeleton.vue';
import {
  placeLegacyRelatedFields,
  recordCardHeaderField,
  schedulePlacementLayout,
  recordCardKind,
  recordDetailPresentationLayout,
} from '../record-detail-layout';
import { scheduleColumn } from '../record-schedule';
import { recordCardNotice, recordOpeningView } from '../record-card-view';
import { recordPanelTarget } from '../record-panel-stack';
import { sameValue } from '../value-equality';
import { workflowTaskState } from '../workflow-task-state';
import { sharedTagRelation } from '../tags';
import { canAssignUnassignedTask } from '../use-task-boards';
import { useTaskAssignmentSeen } from '../use-task-assignment-seen';
import { ref, computed, nextTick, inject, provide, watch, defineAsyncComponent } from 'vue';
import {
  widgetAuthoringControls,
  type WidgetAuthoringControls,
} from '@core/layouts/widget-drag-context';
import { useSession } from '@core/auth/use-session';
import {
  activeRecordLayoutFields,
  cardTitleLayout,
  migrateRecordLayout,
} from '@core/layouts/widget-layout';
import type { LayoutDocument } from '@core/layouts/contracts';
import UButton from '@nuxt/ui/components/Button.vue';
import type { DropdownMenuItem } from '@nuxt/ui/components/DropdownMenu.vue';
import UTooltip from '@nuxt/ui/components/Tooltip.vue';
import {
  useObject,
  useRecord,
  useLayout,
  useRecordChanges,
  useRecordPrefetch,
  recordHydration,
} from '../use-record-queries';
import { provideRelationPreviews } from '@core/relations/use-relation-previews';
import type { RecordEnvelope, RecordValues } from '../contracts';
import { useRecordActions } from '../use-record-actions';
import { recordTitle } from '../record-title';
import { useCreationTitle } from '../use-creation-title';
import { sameRecordProjection } from '@core/routing/routes';
import { useLabels } from '@core/i18n/use-labels';
import RecordForm from '@core/forms/RecordForm.vue';
import RecordDraftScope from '@core/forms/RecordDraftScope.vue';
import { compileDraft, type DraftEntry, type DraftIssue } from '@core/forms/record-draft';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import {
  recordsPort,
  fieldsPort,
  recordLayoutAuthoringPort,
  sessionPort,
} from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useLayoutEditorMode } from '@core/shell/use-layout-editor-mode';
import { useUnsavedChanges } from '@core/forms/use-unsaved-changes';
import UnsavedChangesDialog from '@core/forms/UnsavedChangesDialog.vue';
import LayoutRenderer from '@core/layouts/LayoutRenderer.vue';
import TaskCrmOwner from './TaskCrmOwner.vue';
import ResourceGrantField from '@core/resources/ResourceGrantField.vue';
import { resourceGrantModes } from '@core/resources/resource-grants';
import RelationField from '@core/relations/views/RelationField.vue';
import RelatedViewWidget from '@core/relations/views/RelatedViewWidget.vue';
import RelatedCardSection from '@core/relations/views/RelatedCardSection.vue';
import AnalyticsWidget from '@core/analytics/AnalyticsWidget.vue';
import PipelineStageBar from '@core/pipelines/PipelineStageBar.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { useNotifications } from '@core/ui/use-notifications';
import ConfirmDialog from '@core/ui/ConfirmDialog.vue';
import RecordField from './RecordField.vue';
import RecordCardTitle from './RecordCardTitle.vue';
import type { InlineControl } from '../inline-field-editor-props';
import { imageTitle } from '@core/fields/image';
import RecordCollaboration from '@core/collaboration/RecordCollaboration.vue';
import { useRecordCardCounts } from '../use-record-card-counts';
import FileUpload from '@core/collaboration/FileUpload.vue';
import RecordAttachments from '@core/collaboration/RecordAttachments.vue';
import RecordFeed from '@core/collaboration/RecordFeed.vue';
import { usePageBreadcrumbs } from '@core/shell/breadcrumbs';
import { recordsRoute, namedRoute, routeNames, taskObjectKey } from '@core/routing/routes';
import { useRouter } from 'vue-router';
import { usePaintedSelection } from '@core/ui/use-painted-selection';
import { navigationFeedback } from '@core/routing/navigation-feedback';
const PlacementSchedule = defineAsyncComponent(() => import('./TaskCardSchedule.vue'));
const uiText = useUiText();

const props = withDefaults(
  defineProps<{
    objectKey: string;
    recordId: string;
    page?: boolean;
    configure?: boolean;
    fullEditEnabled?: boolean;
    back?: boolean;
    managed?: boolean;
  }>(),
  { page: false, fullEditEnabled: false },
);
const emit = defineEmits<{
  archived: [];
  dirty: [value: boolean];
  mode: [page: boolean];
  close: [];
  back: [];
  linked: [objectKey: string, recordId: string];
  interaction: [];
  title: [title: string];
}>();
const router = useRouter();
const presentation = usePaintedSelection(
  () => `${props.objectKey}:${props.recordId}`,
  navigationFeedback(router),
);
const prefetchRecord = useRecordPrefetch();
const linkedRecord = ref<{ objectKey: string; recordId: string }>();
function followLink(event: MouseEvent) {
  if (props.managed) return;
  if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)
    return;
  const element = event.target instanceof Element ? event.target : undefined;
  if (element?.closest('.record-workspace') !== root.value?.querySelector('.record-workspace'))
    return;
  const anchor = element?.closest('a[href]');
  if (
    !anchor ||
    anchor.hasAttribute('download') ||
    (anchor.getAttribute('target') && anchor.getAttribute('target') !== '_self')
  )
    return;
  const target = recordPanelTarget(anchor.getAttribute('href')!, location.href);
  if (!target) return;
  event.preventDefault();
  event.stopPropagation();
  openLinked(target.objectKey, target.recordId);
}
async function openLinked(objectKey: string, recordId: string) {
  if (!(await requestLeave())) return;
  if (props.managed) {
    emit('linked', objectKey, recordId);
    return;
  }
  const target = { objectKey, recordId };
  void prefetchRecord(target.objectKey, target.recordId);
  linkedRecord.value = target;
}
const LinkedRecordOpeningHost = inject(recordOpeningView, undefined);
const metadata = useObject(() => props.objectKey);
const tagRelation = computed(() => sharedTagRelation(metadata.data.value));
const TaskContextTab = defineAsyncComponent(() => import('./TaskContextTab.vue'));
const TaskCardBoard = defineAsyncComponent(() => import('./TaskCardBoard.vue'));
const CrmTaskContextTab = defineAsyncComponent(() => import('./CrmTaskContextTab.vue'));
const ResourceLoad = defineAsyncComponent(() => import('@core/resources/ResourceLoad.vue'));
const TaskResourceSection = defineAsyncComponent(
  () => import('@core/resources/TaskResourceSection.vue'),
);
const resourceSectionOpen = ref(false);
const TaskDependencyField = defineAsyncComponent(() => import('./TaskDependencyField.vue'));
const TaskCardList = defineAsyncComponent(() => import('./TaskCardList.vue'));
const RecordTagRow = defineAsyncComponent(() => import('./RecordTagRow.vue'));
const MarkdownEditor = defineAsyncComponent(() => import('@core/fields/views/MarkdownEditor.vue'));
const tasksSection = ref<HTMLDetailsElement>();
const tasksOpen = ref(false);
const taskCard = computed(() => props.objectKey === taskObjectKey);
const resourceCard = computed(() => ['Performer', 'PlanningResource'].includes(props.objectKey));
const bookingAccessFields = computed(() =>
  resourceCard.value
    ? (metadata.data.value?.fields
        .filter((f) => f.api.read && ['bookingUsers', 'managers'].includes(f.key))
        .map((f) => f.key) ?? [])
    : [],
);
const crmCard = computed(() => recordCardKind(metadata.data.value) === 'crm');
const readingCard = computed(() => taskCard.value || crmCard.value);
const taskDescription = computed(() =>
  metadata.data.value?.fields.find(
    (field) => field.key === 'descriptionMarkdown' && field.api.read,
  ),
);
const taskLinks = computed(
  () =>
    taskCard.value &&
    metadata.data.value?.fields.some((field) => field.key === 'contexts' && field.api.read),
);
const taskMetadata = useObject(() => (metadata.data.value?.ui.tasksEnabled ? taskObjectKey : ''));
const taskContextRelation = computed(() =>
  metadata.data.value?.ui.tasksEnabled && !blocksCachedData(taskMetadata.error.value)
    ? taskMetadata.data.value?.relations.find(
        (relation) =>
          relation.key === 'contexts' && relation.relatedObjects.includes(props.objectKey),
      )
    : undefined,
);
const mobile = useMobileLayout();
const layout = useLayout(
  () => props.objectKey,
  () => 'detail',
  () => Boolean(metadata.data.value),
);
const root = ref<HTMLElement>();
const settingsOpen = ref(false);
const projection = computed<'mobile' | 'full' | 'compact'>(() =>
  mobile.value ? 'mobile' : props.page ? 'full' : 'compact',
);
const authoring = inject(recordLayoutAuthoringPort, undefined);
const session = inject(sessionPort, undefined) ? useSession() : undefined;
const canConfigure = computed(() =>
  Boolean(authoring && session?.administrativeAccess('settings', 'write')),
);
const taskApi = inject(recordsPort, undefined);
const taskLocation = useQuery({
  queryKey: computed(() => ['task-list-location', props.recordId]),
  enabled: computed(() => taskCard.value && !!taskApi),
  queryFn: ({ signal }) => taskApi!.taskListLocation(props.recordId, signal),
});
const layoutEditorMode = useLayoutEditorMode();
const customizing = ref(false);
const configureConsumed = ref(false);
const customizedLayout = ref<LayoutDocument>();
const selectedWidget = ref<string>();
const authoringTools = ref<WidgetAuthoringControls>();
const pendingFieldSettings = ref<string>();
function openPendingFieldSettings() {
  const key = pendingFieldSettings.value;
  const tools = authoringTools.value;
  if (!key || !tools?.editField || !customizing.value || !canConfigure.value) return;
  pendingFieldSettings.value = undefined;
  tools.editField(key);
}
function editFieldSettings(key: string) {
  if (!canConfigure.value) return;
  pendingFieldSettings.value = key;
  customize();
  if (!customizing.value) pendingFieldSettings.value = undefined;
  else openPendingFieldSettings();
}
watch(authoringTools, openPendingFieldSettings, { flush: 'post' });
provide(widgetAuthoringControls, {
  addWidget: (region, kind) => {
    selectedWidget.value = undefined;
    authoringTools.value?.addWidget(region, kind);
  },
  addTab: () => authoringTools.value?.addTab(),
  renameTab: (id, title) => authoringTools.value?.renameTab?.(id, title),
  chooseSectionFields: (id) => authoringTools.value?.chooseSectionFields?.(id),
  addFields: (id, choose) => {
    selectedWidget.value = id;
    void nextTick(() => authoringTools.value?.addFields?.(id, choose));
  },
  createField: (id) => {
    selectedWidget.value = id;
    authoringTools.value?.createField?.(id);
  },
  relationWidget: (tabId) => {
    const widgets = resolvedLayout.value?.tabs?.find((tab) => tab.id === tabId)?.widgets;
    return widgets?.length === 1 && widgets[0]?.kind === 'relation' ? widgets[0].id : undefined;
  },
  reorderTab: (id, before) => authoringTools.value?.reorderTab(id, before),
  removeWidget: (id) => authoringTools.value?.removeWidget?.(id),
  removeTab: (id) => authoringTools.value?.removeTab?.(id),
  configureObject: () => authoringTools.value?.configureObject?.(),
  configureRelation: (key) => authoringTools.value?.configureRelation?.(key),
  hasRelation: (key) =>
    Boolean(metadata.data.value?.relations.some((relation) => relation.field === key)),
  hasField: (key) => Boolean(authoringTools.value?.hasField?.(key)),
  editField: editFieldSettings,
  get imageMode() {
    return taskCard.value ? undefined : authoringTools.value?.imageMode;
  },
  setImageMode: (mode) => authoringTools.value?.setImageMode?.(mode),
});
const activeSection = ref<string>();
const taskBoardId = ref<string>();
const editorPreview = inject(layoutEditorPort, undefined);
const resolvedLayout = computed(() => {
  if (customizedLayout.value) return customizedLayout.value;
  if (!layout.data.value || !metadata.data.value) return undefined;
  const location = taskCard.value ? taskLocation.data.value : undefined;
  const source = location?.layout ?? layout.data.value;
  const migrated = cardTitleLayout(
    migrateRecordLayout(
      editorPreview?.layout(source, metadata.data.value, location?.templateKey) ?? source,
      [],
      metadata.data.value.fields,
    ),
    metadata.data.value.titleField,
  );
  return taskCard.value
    ? taskScopedLayout(migrated, taskLocation.data.value?.templateKey, taskBoardId.value)
    : migrated;
});
const presentationLayout = computed(() =>
  resolvedLayout.value && metadata.data.value
    ? recordDetailPresentationLayout(
        schedulePlacementLayout(resolvedLayout.value, metadata.data.value),
      )
    : undefined,
);
const publishedDetailLayout = computed(() => {
  const original = presentationLayout.value;
  return original && taskCard.value && !customizing.value
    ? recordDetailPresentationLayout(original, taskFixedFields)
    : original;
});
const sectionTitle = computed(() =>
  sectionHasTitle(
    detailLayout.value,
    metadata.data.value?.titleField,
    props.page ? 'full' : 'standard',
  ),
);
const visibleSections = ref<readonly string[]>([]);
function setVisibleSections(ids: string[]) {
  if (!sameValue(visibleSections.value, ids)) visibleSections.value = ids;
}
const hydrationContext = computed(() =>
  metadata.data.value && resolvedLayout.value
    ? {
        metadata: metadata.data.value,
        layout: resolvedLayout.value,
        variant: props.page ? ('full' as const) : ('standard' as const),
        visibleSections: visibleSections.value,
      }
    : undefined,
);
const record = useRecord(
  () => props.objectKey,
  () => props.recordId,
  hydrationContext,
);
const cardVariant = computed(() => (props.page ? 'full' : 'standard'));
const recordPreferences = useRecordPreferences(() => props.objectKey);
const legacyRelatedKeys = computed(() =>
  customizing.value ? [] : (recordPreferences.values.value.cardRelatedFields ?? []),
);
const placedRelatedKeys = computed(
  () =>
    new Set(
      publishedDetailLayout.value
        ? layoutFields(selectCardVariant(publishedDetailLayout.value, cardVariant.value)).filter(
            (key) => key.includes('.'),
          )
        : [],
    ),
);
const relatedChoices = useRelatedDisplayFields(() =>
  placedRelatedKeys.value.size || legacyRelatedKeys.value.length ? metadata.data.value : undefined,
);
const relatedByKey = computed(() => {
  const legacyKeys = new Set(legacyRelatedKeys.value);
  return new Map(
    relatedChoices.value
      .filter((field) => placedRelatedKeys.value.has(field.key) || legacyKeys.has(field.key))
      .map((field) => [field.key, field]),
  );
});
const relatedDescriptors = computed(() =>
  [...relatedByKey.value.values()].map(({ key, field }): FieldDescriptor => ({
    ...field,
    key,
    required: false,
    rules: undefined,
    rulesUnavailable: undefined,
    editability: 'read_only',
    writable: false,
    uiEditable: false,
    inlineEditable: false,
    api: { ...field.api, write: false },
  })),
);
const detailLayout = computed(() => {
  const layout = publishedDetailLayout.value;
  return (
    layout &&
    placeLegacyRelatedFields(
      layout,
      cardVariant.value,
      legacyRelatedKeys.value.filter((key) => relatedByKey.value.has(key)),
    )
  );
});
const displayedRelatedFields = computed(() => {
  if (!detailLayout.value) return [];
  return activeRecordLayoutFields(detailLayout.value, relatedDescriptors.value, {
    variant: cardVariant.value,
    visibleSections: visibleSections.value,
  }).flatMap((key) => {
    const option = relatedByKey.value.get(key);
    return option ? [option] : [];
  });
});
const relatedRecords = useRelatedDisplayRecords(
  () => displayedRelatedFields.value,
  () => (record.data.value ? [record.data.value] : []),
  () => true,
);
const relatedRecord = (relation: string) => {
  const anchor = record.data.value;
  return anchor && relatedRecords.value.get(relation)?.get(anchor.id);
};
const concealedRelatedFields = computed(() => {
  if (customizing.value) return [];
  return displayedRelatedFields.value.flatMap((option) => {
    const target = relatedRecord(option.relation.field);
    if (!target) return [];
    const fields = option.target.fields;
    return fieldRuleState(option.field, recordFieldValues(fields, target), fields).visible
      ? []
      : [option.key];
  });
});
watch(
  () => record.data.value?.values.boardId,
  (board) => {
    taskBoardId.value = typeof board === 'string' ? board : undefined;
  },
  { immediate: true },
);
watch(
  () => record.data.value,
  (current, previous) => {
    if (
      taskCard.value &&
      current &&
      previous?.id === current.id &&
      previous.version !== current.version
    )
      void taskLocation.refetch();
  },
);
useTaskAssignmentSeen(() =>
  taskCard.value && resolvedLayout.value ? record.data.value : undefined,
);
provideRelationPreviews(
  () => metadata.data.value,
  () => (record.data.value ? [record.data.value] : []),
  () => (hydrationContext.value ? (recordHydration(hydrationContext.value)?.fields ?? []) : []),
  () => Boolean(metadata.data.value),
  {
    pending: () => record.isFetching.value,
    error: () => record.error.value,
    retry: () => {
      void record.refetch();
    },
    legacy: false,
    hydration: () => Boolean(hydrationContext.value && recordHydration(hydrationContext.value)),
  },
);
function customize() {
  if (
    (taskCard.value && !taskLocation.data.value?.templateKey) ||
    customizing.value ||
    !canConfigure.value ||
    busy.value ||
    !resolvedLayout.value
  )
    return;
  customizedLayout.value = JSON.parse(JSON.stringify(resolvedLayout.value)) as LayoutDocument;
  customizing.value = true;
  layoutEditorMode.value = true;
}
watch(
  [() => props.configure, canConfigure, resolvedLayout, () => taskLocation.data.value?.templateKey],
  () => {
    if (
      props.configure &&
      !configureConsumed.value &&
      canConfigure.value &&
      resolvedLayout.value &&
      (!taskCard.value || taskLocation.data.value?.templateKey)
    ) {
      configureConsumed.value = true;
      customize();
    }
  },
);
function finishCustomize() {
  pendingFieldSettings.value = undefined;
  settingsOpen.value = false;
  customizing.value = false;
  customizedLayout.value = undefined;
}
const edit = ref<RecordEnvelope>();
const titleNumber = useCreationTitle(
  () => metadata.data.value,
  () => Boolean(edit.value),
  () => edit.value?.id,
);
const remote = useRecordChanges(
  () => props.objectKey,
  () => props.recordId,
  () => edit.value?.version,
);
const dirty = ref(false);
const inlineScope = ref<InstanceType<typeof RecordDraftScope>>();
const inlineIssues = ref<DraftIssue[]>([]);
const form = ref<InstanceType<typeof RecordForm>>();
const transferred = ref<Record<string, DraftEntry>>({});
const runtime = requireInjection(fieldsPort);
const deleteDialog = ref(false);
const actions = useRecordActions();
const notices = useNotifications();
const labels = useLabels();
const busy = computed(() => actions.busy.value || Boolean(inlineScope.value?.busy));
watch(
  [
    layoutEditorMode,
    canConfigure,
    busy,
    resolvedLayout,
    () => taskLocation.data.value?.templateKey,
  ],
  () => {
    if (layoutEditorMode.value) customize();
  },
  { immediate: true },
);
watch(layoutEditorMode, (enabled) => {
  if (!enabled) finishCustomize();
});
watch(
  () => [props.objectKey, props.recordId],
  () => {
    activeSection.value = undefined;
    finishCustomize();
    configureConsumed.value = false;
    if (layoutEditorMode.value) void nextTick(customize);
  },
);

const cardMenu = computed<DropdownMenuItem[]>(() => {
  const items: DropdownMenuItem[] = [];
  const root = record.data.value;
  const descriptor = metadata.data.value;
  if (
    root?.values.isCrmRoot === true &&
    root.values.taskOutcome === 'open' &&
    descriptor?.actions.update
  )
    items.push({
      label: translateUi('recordsCancelTask'),
      icon: 'i-tabler-circle-x',
      disabled: busy.value,
      onSelect: () => void actions.taskOutcome(root, 'failure', descriptor.modelRevision),
    });
  if (canConfigure.value)
    items.push({
      label: translateUi('recordsConfigureLayout'),
      icon: 'i-tabler-layout-dashboard',
      disabled: busy.value || customizing.value,
      onSelect: customize,
    });
  if (root && !root.deletedAt && descriptor?.actions.delete)
    items.push({
      label: translateUi('recordsDeleteRecord'),
      icon: 'i-tabler-trash',
      color: 'error',
      disabled: busy.value,
      onSelect: () => (deleteDialog.value = true),
    });
  return items;
});
const visualDescription = ref(true);
const formattingTarget = ref<HTMLElement | null>(null);
watch(
  () => props.recordId,
  () => (visualDescription.value = true),
);
const markdownDescription = computed<InlineControl | undefined>(() => {
  if (!taskDescription.value) return;
  const values = record.data.value?.values;
  const showLegacy =
    values?.['descriptionMarkdown'] == null &&
    metadata.data.value?.fields.some((field) => field.key === 'description' && field.api.read);
  return {
    component: MarkdownEditor,
    props: {
      legacy: showLegacy ? values?.['description'] : undefined,
      visual: visualDescription.value,
      toolbarTarget: formattingTarget.value,
    },
  };
});
const leaving = useUnsavedChanges({
  dirty: () => dirty.value,
  busy: () => busy.value,
  save: savePending,
  settle: () => inlineScope.value?.flushAutosaves(),
  sameSession: sameRecordProjection,
});
async function selectReadingSection(section: string) {
  activeSection.value = section;
  if (crmCard.value && dirty.value) await inlineScope.value?.flushAutosaves();
}
async function revealTasks() {
  if (dirty.value) await inlineScope.value?.flushAutosaves();
  tasksOpen.value = true;
  await nextTick();
  tasksSection.value?.scrollIntoView({ block: 'nearest' });
}
const notice = inject(recordCardNotice, undefined);
const noticeComponent = computed(() => notice?.(props.objectKey));
const workflowState = computed(() => workflowTaskState(record.data.value));
const subtaskRelation = computed(() =>
  metadata.data.value?.relations.find((item) => item.field === 'subtasks'),
);
const crmParent = computed(() => {
  const target = record.data.value?.relationPreviews?.contexts?.items.find(
    (item) => item.objectKey === taskLocation.data.value?.crmObject,
  );
  return target && { objectKey: target.objectKey, recordId: target.id };
});
const crmBoardMetadata = useObject(() => taskLocation.data.value?.crmObject ?? '');
const boardOwnerId = computed(
  () => taskLocation.data.value?.listId ?? crmBoardMetadata.data.value?.objectId,
);
const canAddChild = computed(() => {
  const location = taskLocation.data.value;
  const schema = metadata.data.value?.valuesSchemas.create.properties;
  return (
    !!location &&
    !location.ambiguous &&
    !taskLocation.error.value &&
    !!metadata.data.value?.actions.create &&
    !!schema?.parent &&
    !!schema[metadata.data.value.titleField ?? ''] &&
    (location.kind !== 'list' || (!!location.listId && !!schema.lists)) &&
    (location.kind !== 'crm' || (!!location.crmObject && (!crmParent.value || !!schema.contexts)))
  );
});
const parentCompleted = computed(() => record.data.value?.values.completed === true);
const canReopenParent = computed(
  () =>
    metadata.data.value?.actions.update &&
    !workflowState.value &&
    metadata.data.value.fields.some((field) => field.key === 'completed' && field.api.write),
);
const childrenOpen = ref(false);
const filesOpen = ref(false);
const cache = useQueryClient();
const plannedTasks = computed(
  () =>
    metadata.data.value?.fields.some((field) => field.config.pipelineRole === 'status') === true,
);
const { fileCount, taskCount } = useRecordCardCounts(
  () => ({ objectKey: props.objectKey, recordId: props.recordId }),
  () =>
    readingCard.value && !!record.data.value && !record.data.value.deletedAt && !record.error.value,
  () => plannedTasks.value,
  () => taskContextRelation.value,
  () => taskMetadata.data.value?.relations.find((relation) => relation.field === 'subtasks'),
);
function showUploadedFiles() {
  filesOpen.value = true;
  void cache.invalidateQueries({
    queryKey: ['records', props.objectKey, props.recordId, 'attachments'],
  });
}
const historyOpen = ref(false);
const childSection = ref<HTMLDetailsElement>();
const childEntry = ref<InstanceType<typeof TaskContextTab>>();
const childEntryRequested = ref(false);
const dependencySection = ref<HTMLDetailsElement>();
const dependenciesOpen = ref(false);
const dependencyRelations = computed(
  () =>
    metadata.data.value?.relations.filter(
      (r) =>
        ['predecessors', 'successors'].includes(r.field) &&
        metadata.data.value?.fields.some((f) => f.key === r.field && f.api.read),
    ) ?? [],
);
const historySection = ref<HTMLDetailsElement>();
async function reopenForChild() {
  const parent = record.data.value;
  const descriptor = metadata.data.value;
  if (!parent || !descriptor || !parentCompleted.value || !canReopenParent.value) return;
  await actions.taskOutcome(parent, 'open', descriptor.modelRevision);
  if (props.recordId === parent.id && !parentCompleted.value) await startChild();
}
async function startChild() {
  childEntryRequested.value = true;
  childrenOpen.value = true;
  await nextTick();
  childSection.value?.scrollIntoView({ block: 'nearest' });
  childEntry.value?.openEntry();
}
watch(
  () => props.recordId,
  () => {
    childEntryRequested.value = false;
    childrenOpen.value = false;
    dependenciesOpen.value = false;
    filesOpen.value = false;
    historyOpen.value = false;
  },
);
function requestLeave() {
  return leaving.requestLeave();
}
defineExpose({ requestLeave });
const title = computed(() =>
  record.data.value && metadata.data.value
    ? metadata.data.value.titleField &&
      !metadata.data.value.fields.some(
        (field) => field.key === metadata.data.value?.titleField && field.api.read,
      )
      ? props.recordId
      : recordTitle(record.data.value, metadata.data.value.titleField)
    : props.recordId,
);
watch(title, (value) => emit('title', value), { immediate: true });
usePageBreadcrumbs(
  () =>
    props.page && !props.managed
      ? [
          { label: labels.t('home'), to: namedRoute(routeNames.dashboard) },
          { label: labels.entity(props.objectKey, true), to: recordsRoute(props.objectKey) },
          { label: title.value },
        ]
      : [],
  10,
);
provide(imageTitle, title);
const imageField = computed(() =>
  metadata.data.value?.fields.find((field) => field.type === 'image' && field.api.read),
);
const titleField = computed(() =>
  metadata.data.value?.fields.find(
    (field) => field.key === metadata.data.value?.titleField && field.api.read,
  ),
);

function changed(value: boolean) {
  inlineIssues.value = [];
  dirty.value = value;
  emit('dirty', value);
}
function startEdit() {
  if (!record.data.value || busy.value) return;
  const snapshot = inlineScope.value?.snapshot();
  transferred.value = snapshot?.entries ?? {};
  const source = JSON.parse(JSON.stringify(record.data.value)) as RecordEnvelope;
  source.values = { ...source.values, ...snapshot?.original };
  edit.value = source;
}
function cancelEdit() {
  inlineScope.value?.reset();
  edit.value = undefined;
  transferred.value = {};
  changed(false);
}
function discardPending() {
  if (leaving.saving.value || busy.value) return;
  cancelEdit();
  leaving.discard();
}
async function save(values: RecordValues): Promise<boolean> {
  if (!edit.value || !metadata.data.value || busy.value) return false;
  const source = edit.value;
  try {
    if (
      !Object.keys(values).length ||
      (await actions.update(
        { ...source, version: form.value?.saveVersion() ?? source.version },
        values,
        metadata.data.value.modelRevision,
        true,
        undefined,
        undefined,
        { errorMode: 'throw' },
      ))
    ) {
      cancelEdit();
      return true;
    }
  } catch (error) {
    if (!form.value?.reportError(error)) notices.error(error);
  }
  return false;
}
async function savePending(): Promise<boolean> {
  if (edit.value) {
    const values = form.value?.collect();
    return values ? save(values) : false;
  }
  if (!record.data.value || !metadata.data.value || busy.value) return false;
  const snapshot = inlineScope.value?.snapshot();
  if (!snapshot) return false;
  const result = compileDraft(
    metadata.data.value,
    snapshot.entries,
    { ...record.data.value.values, ...snapshot.original },
    runtime,
    labels.timeZone.value,
    labels.locale.value,
  );
  if (result.issues.length) {
    inlineIssues.value = result.issues;
    if (props.fullEditEnabled) {
      startEdit();
      await nextTick();
      form.value?.collect();
    } else
      inlineScope.value?.validation.show(
        result.issues.map(({ field, code }) => ({
          field,
          text: labels.t(code),
        })),
      );
    return false;
  }
  try {
    if (
      Object.keys(result.values).length &&
      !(await actions.update(
        record.data.value,
        result.values,
        metadata.data.value.modelRevision,
        true,
        undefined,
        undefined,
        { errorMode: 'throw' },
      ))
    )
      return false;
  } catch (error) {
    if (!inlineScope.value?.validation.report(error)) notices.error(error);
    return false;
  }
  inlineScope.value?.reset();
  changed(false);
  return true;
}
async function remove() {
  if (
    record.data.value &&
    metadata.data.value &&
    (await actions.remove(record.data.value, metadata.data.value.modelRevision))
  ) {
    deleteDialog.value = false;
    emit('archived');
  }
}
</script>

<template>
  <ErrorState
    v-if="
      (edit && blocksCachedData(remote.error.value)) ||
      (metadata.error.value && (!metadata.data.value || blocksCachedData(metadata.error.value))) ||
      (record.error.value && (!record.data.value || blocksCachedData(record.error.value))) ||
      (layout.error.value && (!layout.data.value || blocksCachedData(layout.error.value)))
    "
    :error="metadata.error.value ?? record.error.value ?? layout.error.value ?? remote.error.value"
    @retry="
      metadata.refetch();
      record.refetch();
      layout.refetch();
      if (edit) remote.refetch();
    "
  />
  <RecordWorkspaceSkeleton
    v-else-if="
      presentation.pending.value || !metadata.data.value || !record.data.value || !resolvedLayout
    "
    :object-key="objectKey"
    :metadata="metadata.data.value"
    :layout="presentationLayout"
    :presentation="projection"
    :back="back || mobile"
    @mode="emit('mode', $event)"
    @back="mobile && !back ? emit('close') : emit('back')"
    @close="emit('close')"
  />
  <div v-else ref="root" class="record-card-host" @click.capture="followLink">
    <RecordDraftScope
      ref="inlineScope"
      v-slot="{ conflicts, fieldVisible }"
      :metadata="metadata.data.value"
      :record="record.data.value"
      @dirty="!edit && changed($event)"
    >
      <RecordCard
        :expanded="page"
        :show-mode="!mobile"
        :closable="!mobile"
        :back="back || mobile"
        :presentation="projection"
        :kind="taskCard ? 'task' : crmCard ? 'crm' : undefined"
        :class="{
          'record-workspace--customize': customizing,
        }"
        :menu="cardMenu"
        :metadata="readingCard ? metadata.data.value : undefined"
        :record="record.data.value"
        :draft-values="edit ? (form?.values ?? edit.values) : undefined"
        :board-owner-id="boardOwnerId"
        :controls-disabled="busy"
        :commit="!!edit"
        :saving="actions.busy.value"
        :save-disabled="form?.scheduleInvalid"
        :save-label="labels.t('save')"
        :cancel-label="labels.t('cancel')"
        @fields="form?.setHeaderValues($event)"
        @invalid-schedule="form?.setScheduleInvalid($event)"
        @save="form?.submit()"
        @cancel="cancelEdit"
        @mode="emit('mode', $event)"
        @back="mobile && !back ? emit('close') : emit('back')"
        @close="emit('close')"
      >
        <template #tools>
          <FieldTheme size="md" settings>
            <component
              :is="authoring"
              ref="authoringTools"
              v-if="customizing && authoring"
              :metadata="metadata.data.value"
              :layout="resolvedLayout"
              :selected="selectedWidget"
              :task-board-id="taskBoardId"
              :task-template="taskCard ? taskLocation.data.value?.templateKey : undefined"
              :base-layout="layout.data.value"
              :fixed-fields="taskCard ? taskFixedFields : undefined"
              :active-section="activeSection"
              :variant="page ? 'full' : 'standard'"
              :compact="projection !== 'full'"
              v-model:panel-open="settingsOpen"
              @update:layout="customizedLayout = $event"
              @update:active-section="activeSection = $event"
              @close="finishCustomize"
            />
          </FieldTheme>
        </template>
        <template #actions="{ size, availableWidth }">
          <RecordActionBar
            :size="size"
            :available-width="availableWidth"
            :object-key="objectKey"
            surface="record"
            :record-ids="[recordId]"
          >
            <UButton
              v-if="actions.undoChanges.has(`${objectKey}:${recordId}`)"
              color="neutral"
              variant="ghost"
              icon="i-tabler-arrow-back-up"
              :loading="busy"
              :aria-label="uiText('recordsUndoLastChange')"
              @click="actions.undo(record.data.value)"
            />
            <UTooltip
              v-if="!edit && fullEditEnabled && metadata.data.value.actions['update']"
              :text="labels.t('edit')"
              ><UButton
                color="neutral"
                variant="outline"
                icon="i-tabler-pencil"
                :aria-label="labels.t('edit')"
                :disabled="busy"
                @click="startEdit"
            /></UTooltip>
            <slot
              name="header-actions"
              :record="record.data.value"
              :metadata="metadata.data.value"
            />
          </RecordActionBar>
        </template>
        <template #notice>
          <ErrorState
            v-if="metadata.error.value || record.error.value || layout.error.value"
            :error="metadata.error.value ?? record.error.value ?? layout.error.value"
            @retry="
              metadata.refetch();
              record.refetch();
              layout.refetch();
            "
          />
          <component
            :is="noticeComponent"
            v-if="noticeComponent && workflowState && !record.data.value.deletedAt"
            :key="recordId"
            :record="record.data.value"
          />
        </template>
        <template #default>
          <ErrorState
            v-if="edit && remote.error.value"
            :error="remote.error.value"
            @retry="remote.refetch()"
          />
          <RecordForm
            size="sm"
            v-if="edit"
            ref="form"
            :key="edit.version"
            :initial-entries="transferred"
            :remote="remote.data.value"
            :descriptor="metadata.data.value"
            :original="edit.values"
            :creation-number="titleNumber.data.value"
            :record="edit"
            :layout="presentationLayout"
            :busy="actions.busy.value"
            external-actions
            :header-fields="readingCard"
            :presentation="projection"
            :variant="page ? 'full' : 'standard'"
            :reveal-section="activeSection"
            @section-open="activeSection = $event"
            @visible-sections="setVisibleSections"
            :customize="customizing"
            :selected="selectedWidget"
            @layout="customizedLayout = $event"
            @select-widget="selectedWidget = $event"
            @save="save"
            @dirty="changed"
            @cancel="cancelEdit"
          />
          <template v-else>
            <div v-for="conflict in conflicts" :key="conflict.key">
              <ErrorState
                :error="`${labels.field(objectKey, conflict.key)}: ${labels.t('draftFieldChanged')}`"
              />
              {{ labels.field(objectKey, conflict.key) }}
              <pre class="whitespace-pre-wrap">{{ conflict.input }}</pre>
              <UButton
                v-if="fullEditEnabled"
                color="neutral"
                variant="outline"
                @click="startEdit"
                >{{ labels.t('edit') }}</UButton
              >
            </div>
            <LayoutRenderer
              :key="recordId"
              :collapsible-groups="crmCard"
              :concealed-fields="[
                ...concealedRelatedFields,
                ...metadata.data.value.fields
                  .filter(
                    (field) =>
                      ['status', 'model'].includes(String(field.config['pipelineRole'])) ||
                      (!customizing &&
                        (bookingAccessFields.includes(field.key) ||
                          (resourceCard &&
                            Object.values(resourceGrantModes).includes(field.key)))) ||
                      (taskCard && taskFixedFields.has(field.key)),
                  )
                  .map((field) => field.key),
              ]"
              :fields="[
                ...relatedDescriptors,
                ...metadata.data.value.fields.filter(
                  (field) =>
                    field.api.read &&
                    (!readingCard ||
                      field.key === scheduleColumn(metadata.data.value!) ||
                      !recordCardHeaderField(
                        field,
                        taskCard ? 'task' : 'crm',
                        metadata.data.value,
                      )) &&
                    (sectionTitle || field.key !== metadata.data.value?.titleField) &&
                    !metadata.data.value?.relations.some(
                      (relation) => relation.field === field.key && relation.sharedTags,
                    ) &&
                    field.type !== 'image',
                ),
              ]"
              :layout="detailLayout"
              :object-key="objectKey"
              :presentation="projection"
              :variant="page ? 'full' : 'standard'"
              :reveal-section="activeSection"
              :reveal-fields="inlineIssues.map((issue) => issue.field)"
              @section-open="selectReadingSection"
              @visible-sections="setVisibleSections"
              :customize="customizing"
              :selected="selectedWidget"
              @change="customizedLayout = $event"
              @select="selectedWidget = $event"
            >
              <template #image>
                <RecordField
                  v-if="imageField && !edit"
                  :field="imageField"
                  :automatic="crmCard"
                  :metadata="metadata.data.value"
                  :record="record.data.value"
                  class="record-image-field"
                />
              </template>
              <template #title>
                <div v-if="taskCard" class="task-card-primary grid min-w-0 gap-2">
                  <section class="task-card-body grid min-w-0 gap-0.5">
                    <RecordCardTitle
                      :disabled="!!record.data.value.deletedAt"
                      :field="titleField"
                      :metadata="metadata.data.value"
                      :record="record.data.value"
                      :title="title"
                    />
                    <div
                      v-if="!record.data.value.deletedAt"
                      class="flex flex-wrap items-center gap-1 py-1"
                    >
                      <UButton
                        v-if="subtaskRelation && canAddChild"
                        size="xs"
                        color="neutral"
                        variant="ghost"
                        icon="i-tabler-plus"
                        @click="startChild"
                        >{{ uiText('recordsSubtask') }}</UButton
                      >
                      <UButton
                        v-if="
                          session?.user.value &&
                          canAssignUnassignedTask(record.data.value, metadata.data.value) &&
                          !workflowState
                        "
                        size="xs"
                        color="neutral"
                        variant="ghost"
                        icon="i-tabler-user-plus"
                        :disabled="actions.busy.value"
                        @click="
                          actions.update(
                            record.data.value,
                            { assignee: session.user.value.id },
                            metadata.data.value.modelRevision,
                          )
                        "
                      >
                        {{ uiText('recordsAssignToMe') }}
                      </UButton>
                      <FileUpload
                        v-if="metadata.data.value.actions.attach"
                        compact
                        :object-key="objectKey"
                        :record-id="recordId"
                        @uploaded="showUploadedFiles"
                      />
                      <UButton
                        v-if="dependencyRelations.length"
                        size="xs"
                        color="neutral"
                        variant="ghost"
                        icon="i-tabler-plus"
                        @click="
                          dependenciesOpen = true;
                          nextTick(() => dependencySection?.scrollIntoView({ block: 'nearest' }));
                        "
                      >
                        {{ uiText('fieldType_relation') }}
                      </UButton>
                      <UButton
                        v-if="
                          metadata.data.value.feedEnabled && metadata.data.value.actions.read_feed
                        "
                        size="xs"
                        color="neutral"
                        variant="ghost"
                        icon="i-tabler-history"
                        @click="
                          historyOpen = true;
                          nextTick(() => historySection?.scrollIntoView({ block: 'nearest' }));
                        "
                        >{{ uiText('collaborationHistory') }}</UButton
                      >
                    </div>
                  </section>
                </div>
                <div
                  v-if="!taskCard"
                  class="record-workspace-heading"
                  :class="{ 'crm-card-heading': crmCard }"
                >
                  <RecordCardTitle
                    :disabled="!!record.data.value.deletedAt"
                    v-if="!edit || !titleField"
                    :automatic="crmCard"
                    :field="titleField"
                    :metadata="metadata.data.value"
                    :record="record.data.value"
                    :title="title"
                  />
                  <div
                    v-if="crmCard && !record.data.value.deletedAt"
                    class="flex flex-wrap gap-1 py-1"
                  >
                    <FileUpload
                      v-if="metadata.data.value.actions.attach"
                      compact
                      :object-key="objectKey"
                      :record-id="recordId"
                      @uploaded="showUploadedFiles"
                    />
                    <UButton
                      v-if="taskContextRelation"
                      variant="ghost"
                      color="neutral"
                      size="xs"
                      icon="i-tabler-list-check"
                      @click="revealTasks"
                      >{{ uiText('tasksWorkspace') }}</UButton
                    >
                    <UButton
                      v-if="
                        metadata.data.value.feedEnabled && metadata.data.value.actions.read_feed
                      "
                      variant="ghost"
                      color="neutral"
                      size="xs"
                      icon="i-tabler-history"
                      @click="
                        historyOpen = true;
                        nextTick(() => historySection?.scrollIntoView({ block: 'nearest' }));
                      "
                      >{{ uiText('collaborationHistory') }}</UButton
                    >
                  </div>
                </div>
              </template>
              <template #relation="{ widget, height }">
                <component
                  :is="crmCard ? RelatedCardSection : RelatedViewWidget"
                  :customize="customizing"
                  @settings="
                    selectedWidget = widget.id;
                    authoringTools?.addFields?.(widget.id);
                  "
                  :widget="widget"
                  :height="height"
                  :variant="page ? 'full' : 'standard'"
                  :metadata="metadata.data.value"
                  :record="record.data.value"
                  @update:view="authoringTools?.setRelatedView?.(widget.id, $event)"
                  @open="openLinked"
                />
              </template>
              <template #analytics="{ widget }">
                <AnalyticsWidget
                  :widget="widget"
                  :scope="{ objectKey, recordId }"
                  @open="openLinked"
                />
              </template>
              <template #main-footer>
                <div
                  v-if="
                    taskCard ||
                    (tagRelation &&
                      fieldVisible(tagRelation.field) &&
                      !edit &&
                      !record.data.value.deletedAt)
                  "
                  class="grid min-w-0 gap-2 py-2"
                  :class="{ 'task-card-body': taskCard }"
                >
                  <div
                    v-if="tagRelation && fieldVisible(tagRelation.field)"
                    :class="
                      taskCard &&
                      'task-card-composite-field grid grid-cols-[min(var(--record-label-width),60%)_minmax(0,1fr)] items-center gap-2 text-sm'
                    "
                  >
                    <span v-if="taskCard" class="text-muted">{{
                      uiText('relationDisplayTags')
                    }}</span>
                    <RecordTagRow
                      :disabled="!!record.data.value.deletedAt"
                      :key="recordId"
                      :record="record.data.value"
                      :metadata="metadata.data.value"
                      :relation="tagRelation"
                    />
                  </div>
                  <RecordField
                    v-if="taskCard && taskDescription"
                    :key="`${recordId}:${taskDescription.key}`"
                    hide-label
                    :field="taskDescription"
                    :metadata="metadata.data.value"
                    :record="record.data.value"
                    :control="markdownDescription"
                    automatic
                  />
                  <div v-if="taskCard" class="flex min-w-0 items-center justify-between gap-2">
                    <div
                      ref="formattingTarget"
                      class="task-format-anchor relative min-w-0 flex-1"
                    />
                    <UButton
                      v-if="taskDescription?.api.write && metadata.data.value.actions.update"
                      type="button"
                      size="xs"
                      color="neutral"
                      variant="ghost"
                      :aria-pressed="visualDescription"
                      :aria-label="labels.t('taskToggleFormatting')"
                      :title="labels.t('taskToggleFormatting')"
                      @click="visualDescription = !visualDescription"
                      ><span class="font-semibold underline underline-offset-2" aria-hidden="true"
                        >A</span
                      ></UButton
                    >
                  </div>
                </div>
                <PipelineStageBar
                  v-if="
                    metadata.data.value.fields.some(
                      (field) => field.config['pipelineRole'] === 'status',
                    )
                  "
                  :metadata="metadata.data.value"
                  :record="record.data.value"
                  :disabled="busy || !!record.data.value.deletedAt"
                />
              </template>
              <template #default="{ field, widget }">
                <PlacementSchedule
                  v-if="field.key === scheduleColumn(metadata.data.value!)"
                  :metadata="metadata.data.value!"
                  :record="record.data.value"
                  :disabled="!!record.data.value.deletedAt"
                  table
                />
                <CardProjectionField
                  v-else-if="relatedByKey.has(field.key)"
                  :option="relatedByKey.get(field.key)!"
                  :record="relatedRecord(relatedByKey.get(field.key)!.relation.field)"
                  :widget="widget"
                />
                <TaskCrmOwner
                  v-else-if="taskCard && field.key === 'contexts' && taskLinks"
                  :record="record.data.value"
                  :metadata="metadata.data.value"
                  @open="openLinked"
                />
                <div
                  v-else-if="taskCard && field.key === 'lists'"
                  class="task-card-composite-field grid grid-cols-[min(var(--record-label-width),60%)_minmax(0,1fr)] items-center gap-2 text-sm"
                >
                  <span class="text-muted">{{ uiText('list') }}</span>
                  <TaskCardList
                    :disabled="!!record.data.value.deletedAt"
                    :key="recordId"
                    :record="record.data.value"
                    :metadata="metadata.data.value"
                  />
                </div>
                <div
                  v-else-if="
                    taskCard &&
                    field.key === 'boardId' &&
                    boardOwnerId &&
                    !taskLocation.data.value?.ambiguous &&
                    metadata.data.value.fields.some((f) => f.key === 'boardId' && f.api.read)
                  "
                  class="task-card-composite-field grid grid-cols-[min(var(--record-label-width),60%)_minmax(0,1fr)] items-center gap-2 text-sm"
                >
                  <span class="text-muted">{{ uiText('recordsBoardAndStage') }}</span>
                  <TaskCardBoard
                    :key="recordId"
                    :record="record.data.value"
                    :list-id="boardOwnerId"
                    :model-revision="metadata.data.value.modelRevision"
                    :disabled="
                      !metadata.data.value.actions.update ||
                      !!workflowState ||
                      !!record.data.value.deletedAt
                    "
                  />
                </div>
                <RelatedCardSection
                  v-else-if="
                    crmCard && field.type === 'relation_many' && field.key !== tagRelation?.field
                  "
                  :metadata="metadata.data.value"
                  :record="record.data.value"
                  :field-key="field.key"
                  :widget="widget"
                  :customize="customizing"
                  :variant="page ? 'full' : 'standard'"
                  @update:view="widget && authoringTools?.setRelatedView?.(widget.id, $event)"
                  @open="openLinked"
                />
                <RelationField
                  v-else-if="['relation', 'relation_many'].includes(field.type)"
                  :record="record.data.value"
                  :metadata="metadata.data.value"
                  :field-key="field.key"
                  :disabled="
                    field.key === 'assignee' &&
                    (workflowState === 'form' || workflowState === 'approval')
                  "
                />
                <RecordField
                  v-else
                  :field="field"
                  :metadata="metadata.data.value"
                  :record="record.data.value"
                  :disabled="field.key === 'completed' && !!workflowState"
                  :automatic="crmCard"
                />
              </template>
              <template #body-footer="{ services }">
                <section
                  v-if="
                    metadata.data.value.persistence === 'physical' && !record.data.value.deletedAt
                  "
                  class="record-card-services grid min-w-0 pb-3"
                >
                  <details
                    v-if="
                      services.includes('tasks') && taskContextRelation && taskMetadata.data.value
                    "
                    ref="tasksSection"
                    :open="tasksOpen"
                    @toggle="tasksOpen = ($event.target as HTMLDetailsElement).open"
                  >
                    <RecordSectionSummary class="border-t border-default" :count="taskCount">{{
                      uiText('tasksWorkspace')
                    }}</RecordSectionSummary>
                    <CrmTaskContextTab
                      v-if="tasksOpen"
                      :planned="plannedTasks"
                      :anchor="{ objectKey, recordId }"
                      :metadata="taskMetadata.data.value"
                      :relation="taskContextRelation"
                      :active="tasksOpen"
                      :can-link="metadata.data.value.actions['relate'] === true"
                      @open="openLinked(taskObjectKey, $event)"
                    />
                  </details>
                  <details
                    v-if="services.includes('subtasks') && taskCard && subtaskRelation"
                    ref="childSection"
                    :open="childrenOpen"
                    @toggle="childrenOpen = ($event.target as HTMLDetailsElement).open"
                  >
                    <RecordSectionSummary class="border-t border-default">
                      {{ uiText('recordsSubtasks') }}
                      <span class="text-muted">{{
                        record.data.value.relationPreviews?.subtasks?.total
                      }}</span>
                    </RecordSectionSummary>
                    <div
                      v-if="childrenOpen && canAddChild && parentCompleted"
                      class="grid justify-items-start gap-2 py-2"
                    >
                      <p class="text-sm text-muted">
                        {{ uiText('recordsReopenTheParentTaskToAddA') }}
                      </p>
                      <UButton
                        v-if="canReopenParent"
                        size="sm"
                        color="neutral"
                        variant="outline"
                        :disabled="busy"
                        @click="reopenForChild"
                      >
                        {{ uiText('recordsReopenAndAddSubtask') }}
                      </UButton>
                    </div>
                    <TaskContextTab
                      v-if="childrenOpen"
                      ref="childEntry"
                      :start-open="childEntryRequested"
                      :crm-object="taskLocation.data.value?.crmObject ?? undefined"
                      subtasks
                      :anchor="{ objectKey, recordId }"
                      :metadata="metadata.data.value"
                      :relation="subtaskRelation"
                      :active="childrenOpen"
                      :can-link="canAddChild && !parentCompleted"
                      :list-id="taskLocation.data.value?.listId"
                      :crm-context="crmParent"
                      @open="openLinked(taskObjectKey, $event)"
                    />
                  </details>
                  <details
                    v-if="
                      services.includes('dependencies') && taskCard && dependencyRelations.length
                    "
                    ref="dependencySection"
                    :open="dependenciesOpen"
                    @toggle="dependenciesOpen = ($event.target as HTMLDetailsElement).open"
                  >
                    <RecordSectionSummary class="border-t border-default">
                      {{ uiText('relations') }}
                    </RecordSectionSummary>
                    <div v-if="dependenciesOpen" class="grid gap-3">
                      <TaskDependencyField
                        v-for="relation in dependencyRelations"
                        :key="recordId + relation.field"
                        :record="record.data.value"
                        :metadata="metadata.data.value"
                        :relation="relation"
                        :disabled="!!record.data.value.deletedAt"
                      />
                    </div>
                  </details>
                  <details
                    class="border-t border-default"
                    v-if="services.includes('bookingAccess') && bookingAccessFields.length"
                  >
                    <RecordSectionSummary>
                      {{ uiText('recordsWhoCanManageIt') }}
                    </RecordSectionSummary>
                    <ResourceGrantField
                      v-for="key in bookingAccessFields"
                      :key="key"
                      :field-key="key"
                      :record="record.data.value"
                      :metadata="metadata.data.value"
                      :disabled="busy || !!record.data.value.deletedAt"
                    />
                  </details>
                  <ResourceLoad
                    v-if="services.includes('resourceLoad') && resourceCard"
                    :id="recordId"
                  />
                  <details
                    v-if="services.includes('resources') && taskCard"
                    :open="resourceSectionOpen"
                    @toggle="resourceSectionOpen = ($event.target as HTMLDetailsElement).open"
                  >
                    <RecordSectionSummary class="border-t border-default">
                      {{ uiText('recordsResources') }}
                    </RecordSectionSummary>
                    <TaskResourceSection
                      v-if="resourceSectionOpen"
                      :task="{
                        id: recordId,
                        name: recordTitle(record.data.value, metadata.data.value.titleField),
                        version: record.data.value.version,
                      }"
                      :can-edit="!!metadata.data.value.actions.update"
                    />
                  </details>
                  <details
                    v-if="services.includes('files')"
                    :open="filesOpen"
                    @toggle="filesOpen = ($event.target as HTMLDetailsElement).open"
                  >
                    <RecordSectionSummary class="border-t border-default" :count="fileCount">
                      {{ uiText('recordsFiles') }}
                    </RecordSectionSummary>
                    <RecordAttachments
                      v-if="filesOpen"
                      :key="recordId"
                      :object-key="objectKey"
                      :record-id="recordId"
                      :can-attach="metadata.data.value.actions.attach === true"
                    />
                  </details>
                  <details
                    v-if="
                      services.includes('history') &&
                      metadata.data.value.feedEnabled &&
                      metadata.data.value.actions.read_feed
                    "
                    ref="historySection"
                    :open="historyOpen"
                    @toggle="historyOpen = ($event.target as HTMLDetailsElement).open"
                  >
                    <RecordSectionSummary class="border-t border-default">
                      {{ uiText('collaborationHistory') }}
                    </RecordSectionSummary>
                    <RecordFeed
                      v-if="historyOpen"
                      :object-key="objectKey"
                      :record-id="recordId"
                      :metadata="metadata.data.value"
                    />
                  </details>
                </section>
              </template>
            </LayoutRenderer>
          </template>
        </template>
        <template #footer>
          <section
            v-if="metadata.data.value.persistence === 'physical' && !record.data.value.deletedAt"
            class="task-comments-footer"
            :aria-label="uiText('comment')"
          >
            <RecordCollaboration
              hide-tabs
              tab="comments"
              :object-key="objectKey"
              :record-id="recordId"
              :metadata="metadata.data.value"
            />
          </section>
        </template>
        <template #dialogs>
          <LinkedRecordOpeningHost
            v-if="linkedRecord"
            :key="`${linkedRecord.objectKey}:${linkedRecord.recordId}`"
            context="relation"
            :object-key="linkedRecord.objectKey"
            :record-id="linkedRecord.recordId"
            @close="linkedRecord = undefined"
          />
          <UnsavedChangesDialog
            :open="leaving.open.value"
            :busy="leaving.saving.value || busy"
            @save="leaving.saveAndLeave"
            @discard="discardPending"
            @cancel="leaving.cancel"
          />
          <ConfirmDialog
            v-model:open="deleteDialog"
            destructive
            :confirm-label="uiText('recordsYesDelete')"
            :cancel-label="uiText('no')"
            :title="
              metadata.data.value.persistence === 'physical'
                ? labels.t('trashConfirm')
                : uiText('recordsPermanentlyDeleteTheRecordThisCannotBe')
            "
            :description="
              metadata.data.value.persistence === 'physical'
                ? labels.t('trashRetention')
                : undefined
            "
            :busy="actions.busy.value"
            @confirm="remove"
          />
        </template>
      </RecordCard>
    </RecordDraftScope>
  </div>
</template>
