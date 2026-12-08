<script setup lang="ts">
import UCollapsible from '@nuxt/ui/components/Collapsible.vue';
import { computed, onMounted, ref, watch } from 'vue';
import { useQueryClient } from '@tanstack/vue-query';
import UFileUpload from '@nuxt/ui/components/FileUpload.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import { useLabels } from '@core/i18n/use-labels';
import { useUiText } from '@core/i18n/ui-text';
import { ApiError } from '@core/http/errors';
import { keys } from '@core/query/keys';
import { requireInjection } from '@core/runtime/injection';
import { namedRoute, routeNames } from '@core/routing/routes';
import PageHeader from '@core/ui/PageHeader.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { backupPort } from '../ports';
import { dependencyIssues, type BackupPreview } from '../application/backup-api';

const api = requireInjection(backupPort);
const queryClient = useQueryClient();
const { t, entity, field } = useLabels();
const uiText = useUiText();
const mode = ref<'export' | 'restore'>('export');
const catalogue = ref<string[]>([]);
const selection = ref<string[]>([]);
const file = ref<File>();
const encoded = ref('');
const preview = ref<BackupPreview>();
const selectionIssues = ref<BackupPreview['issues']>([]);
const error = ref<unknown>();
const changedChoices = ref(false);
const reviewedPlan = ref<BackupPreview>();
const previewRequestId = ref<string>();
const dependencyError = computed(() => {
  const failure = error.value;
  if (!(failure instanceof ApiError) || failure.code !== 'BACKUP_DEPENDENCY_INVALID')
    return undefined;
  const parsed = dependencyIssues.safeParse(failure.details?.['issues']);
  return parsed.success ? { issues: parsed.data, correlationId: failure.correlationId } : undefined;
});
const issueRequestId = computed(
  () =>
    dependencyError.value?.correlationId ??
    (selectionIssues.value.length ? previewRequestId.value : undefined),
);
const visibleIssues = computed(() => dependencyError.value?.issues ?? selectionIssues.value);

function issueMessage(issue: BackupPreview['issues'][number]) {
  if (issue.code !== 'dependency')
    return uiText('backupIssue_' + issue.code, title(issue.section), issue.count);
  const source = t('backupFieldSchema_' + (issue.schemaSource ?? 'effective'));
  if (issue.reason === 'missingRequiredField' || issue.reason === 'unknownSelectedField')
    return uiText('backupReason_' + issue.reason, issue.entity, issue.field, source);
  if (['missingRecordColumn', 'unknownRecordColumn', 'nullRecordColumn'].includes(issue.reason))
    return uiText(
      'backupReason_' + issue.reason,
      title(issue.section),
      issue.identity ?? t('backupIssueUnknownIdentity'),
      issue.field,
      source,
    );
  const unidentified = t('backupIssueUnknownIdentity');
  return uiText(
    'backupIssueDependency',
    title(issue.section),
    issue.entity,
    issue.identity ?? unidentified,
    issue.field,
    issue.reference ?? unidentified,
    t('backupExpected_' + issue.expected),
    issue.expected === 'catalog' && issue.reason === 'missingTarget'
      ? t('backupCatalogResolution')
      : t('backupReason_' + issue.reason),
  );
}
const fieldSelection = ref<Record<string, string[]>>({});
type SchemaSource = 'destination' | 'archive';
type Section = BackupPreview['sections'][number];
type FieldList = { fields: string[]; required: string[] };
const fieldSchemas = ref<Record<string, Partial<Record<SchemaSource, FieldList>>>>({});
const replacements = ref<Record<string, string>>({});
watch(
  [selection, fieldSelection, replacements],
  () => {
    reviewedPlan.value = undefined;
    selectionIssues.value = [];
  },
  { deep: true, flush: 'sync' },
);
const busy = ref(false);
const canRetryRead = ref(false);
const restored = ref<{ changed: number; skipped: number }>();
let uploadRevision = 0;
let operationRevision = 0;
function fieldSource(row: Section): SchemaSource {
  const definition = 'entity:' + row.key.slice('records:'.length);
  if (!selection.value.includes(definition)) return 'destination';
  const conflict = preview.value?.conflicts.find((item) => item.section === definition);
  return !conflict || replacements.value[conflict.token] === conflict.revision
    ? 'archive'
    : 'destination';
}

function visibleSection(row: Section) {
  const choices = fieldSchemas.value[row.key];
  if (!choices) return row;
  const source = fieldSource(row);
  return {
    ...row,
    fields: choices[source]?.fields ?? [],
    required: choices[source]?.required ?? [],
    schemaSource: source,
  };
}

const sections = computed(() =>
  mode.value === 'export'
    ? catalogue.value.map((key) => ({
        key,
        count: undefined,
        fields: undefined,
        required: undefined,
        dependencies: undefined,
        schemaSource: undefined,
        archiveFields: undefined,
      }))
    : (preview.value?.sections.map(visibleSection) ?? []),
);
function includedFields(key: string, fields: string[], required?: string[]) {
  const explicit = fieldSelection.value[key];
  return explicit
    ? fields.filter((name) => explicit.includes(name) || required?.includes(name))
    : fields;
}
const selectedFields = computed(() =>
  Object.fromEntries(
    sections.value
      .filter(
        (row) => selection.value.includes(row.key) && fieldSelection.value[row.key] !== undefined,
      )
      .map((row) => [row.key, includedFields(row.key, row.fields ?? [], row.required)]),
  ),
);
const ordinarySections = computed(() => sections.value.filter((row) => row.key !== 'credentials'));
const selectedOrdinary = computed(
  () => ordinarySections.value.filter((row) => selection.value.includes(row.key)).length,
);
const credentials = computed(() => sections.value.find((row) => row.key === 'credentials'));
const credentialsDescription = computed(() =>
  t(mode.value === 'restore' ? 'backupCredentialsRestore' : 'backupCredentialsExplicit'),
);
const replacementConflicts = computed(() => {
  if (mode.value !== 'restore') return [];
  const conflicts = (preview.value?.conflicts ?? [])
    .filter((row) => selection.value.includes(row.section))
    .map((row) => ({ ...row, label: conflictLabel(row), description: conflictDescription(row) }));
  const labelCounts = new Map<string, number>();
  for (const { label } of conflicts) labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
  return conflicts.map((row) =>
    row.duplicate && row.title && (labelCounts.get(row.label) ?? 0) > 1
      ? { ...row, label: row.label + ' · ' + row.item }
      : row,
  );
});
function toggleField(
  section: string,
  fields: string[],
  required: string[] | undefined,
  name: string,
  checked: boolean,
) {
  // Keep the explicit selection across schema switches. Hidden optional fields
  // become selected again only when the user selected them in that definition.
  const current = new Set(fieldSelection.value[section] ?? fields);
  if (checked) current.add(name);
  else current.delete(name);
  if (fields.every((key) => current.has(key) || required?.includes(key)))
    delete fieldSelection.value[section];
  else fieldSelection.value[section] = [...current];
}

function discoverFields(report: BackupPreview) {
  fieldSchemas.value = {};
  for (const row of report.sections) {
    if (!row.archiveFields || !row.fields) continue;
    const source = row.schemaSource ?? 'destination';
    fieldSchemas.value[row.key] = {
      archive: { fields: row.archiveFields, required: row.archiveRequired ?? [] },
      [source]: { fields: row.fields, required: row.required ?? [] },
    };
  }
}

function refreshSectionFields(prepared: BackupPreview) {
  if (!preview.value) return;
  const reports = new Map(prepared.sections.map((row) => [row.key, row]));
  preview.value.sections = preview.value.sections.map((row) => {
    const updated = reports.get(row.key);
    if (!updated) return row;
    const choices = fieldSchemas.value[row.key];
    if (choices && updated.fields)
      choices[updated.schemaSource ?? fieldSource(row)] = {
        fields: updated.fields,
        required: updated.required ?? [],
      };
    return { ...row, ...updated };
  });
}
function toggleOrdinary(checked: boolean | 'indeterminate') {
  selection.value = [
    ...(checked === true ? ordinarySections.value.map((row) => row.key) : []),
    ...selection.value.filter((key) => key === 'credentials'),
  ];
  selectionIssues.value = [];
}

function title(key: string) {
  const [kind, owner, part] = key.split(':');
  const layout = part?.startsWith('mobile_')
    ? t('backupMobileLayout') + ' · ' + t(part.slice(7) + 'Layout')
    : part && t(part + 'Layout');
  return [t('backupSection_' + kind), owner && entity(owner), layout].filter(Boolean).join(' · ');
}
const preferenceSubjects: Record<string, string> = {
  mp_user_preference: 'backupConflictUserPreferences',
  mp_filter_preset: 'backupConflictSavedFilter',
  mp_filter_favorite: 'backupConflictFavoriteFilter',
  mp_record_favorite: 'backupConflictFavoriteRecord',
  mp_task_workspace_order: 'backupConflictWorkspaceOrder',
  mp_task_assignment_seen: 'backupConflictSeenAssignments',
  mp_user_notification: 'notifications',
};
const preferenceLabels: Record<string, string> = {
  theme: 'theme',
  accentColor: 'accent',
  density: 'density',
  kanbanColumnWidth: 'kanbanColumnWidth',
  language: 'language',
  timeZone: 'timeZone',
  taskDayStart: 'taskDayStart',
  sidebarCollapsed: 'sidebarCollapsed',
  sidebarFolders: 'backupPreferenceSidebarFolders',
  cardWidths: 'backupPreferenceCardWidths',
  interfaceMode: 'preferenceInterfaceMode',
  calendar: 'calendar',
  taskCalendar: 'backupPreferenceTaskCalendar',
  notifications: 'notifications',
  records: 'records',
  dashboard: 'backupPreferenceDashboard',
};
type Conflict = BackupPreview['conflicts'][number];

function conflictLabel(conflict: Conflict) {
  if (conflict.duplicate) {
    return [t('backupConflictDuplicate'), title(conflict.section), conflict.title || conflict.item]
      .filter(Boolean)
      .join(' · ');
  }
  const [table = ''] = conflict.item.split('/', 1);
  const account = conflict.title || conflict.item.match(/\/(?:\[")?([\da-f-]{36})(?:"\])?$/i)?.[1];
  if (conflict.section === 'credentials') {
    return [t('backupConflictPassword'), account].filter(Boolean).join(' · ');
  }
  if (conflict.section === 'preferences') {
    const subject = preferenceSubjects[table];
    const item = conflict.item.slice(table.length + 1);
    const detail =
      table === 'mp_filter_preset' ? [conflict.title, item].filter(Boolean).join(' · ') : item;
    return [
      subject ? t(subject) : title(conflict.section),
      table === 'mp_user_preference' ? account : detail,
    ]
      .filter(Boolean)
      .join(' · ');
  }
  return [title(conflict.section), conflict.title, conflict.item].filter(Boolean).join(' · ');
}

function conflictDescription(conflict: Conflict) {
  if (conflict.duplicate) return t('backupConflictDuplicateDescription');
  if (conflict.section === 'credentials') return t('backupConflictPasswordDescription');
  if (conflict.section === 'preferences' || conflict.section === 'instancePreferences') {
    const fields = conflict.fields?.map((key) => {
      const label = preferenceLabels[key];
      return label ? t(label) : key;
    });
    return [fields?.join(', '), t('backupConflictPreferencesDescription')]
      .filter(Boolean)
      .join(' · ');
  }
  return conflict.fields?.map((key) => field(conflict.section.slice(8), key)).join(', ');
}

function selectMode(next: 'export' | 'restore') {
  uploadRevision++;
  mode.value = next;
  changedChoices.value = false;
  selection.value =
    next === 'export'
      ? catalogue.value.filter((key) => key !== 'credentials')
      : (preview.value?.sections.map((row) => row.key).filter((key) => key !== 'credentials') ??
        []);
  error.value = undefined;
  canRetryRead.value = false;
  restored.value = undefined;
  selectionIssues.value = [];
}
async function run(action: () => Promise<void>, retryRead = false) {
  const revision = ++operationRevision;
  canRetryRead.value = retryRead;
  error.value = undefined;
  changedChoices.value = false;
  busy.value = true;
  try {
    await action();
  } catch (reason) {
    if (revision === operationRevision) error.value = reason;
  } finally {
    if (revision === operationRevision) busy.value = false;
  }
}
async function load() {
  await run(async () => {
    catalogue.value = await api.catalogue();
    selectMode('export');
  }, true);
}
onMounted(load);
function toggle(key: string, checked: boolean) {
  selectionIssues.value = [];
  error.value = undefined;
  if (!checked && key === 'credentials') {
    for (const row of preview.value?.conflicts ?? [])
      if (row.section === key) delete replacements.value[row.token];
  }
  selection.value = checked
    ? [...selection.value, key]
    : selection.value.filter((item) => item !== key);
}
async function upload(value?: File | null) {
  const revision = ++uploadRevision;
  file.value = value ?? undefined;
  preview.value = undefined;
  fieldSelection.value = {};
  encoded.value = '';
  replacements.value = {};
  selection.value = [];
  restored.value = undefined;
  selectionIssues.value = [];
  if (!value) {
    operationRevision++;
    busy.value = false;
    error.value = undefined;
    canRetryRead.value = false;
    return;
  }
  await run(async () => {
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(value);
    });
    const parsed = await api.process('preview', data);
    if (revision !== uploadRevision) return;
    encoded.value = data;
    discoverFields(parsed);
    preview.value = parsed;
    selection.value = parsed.sections.map((row) => row.key).filter((key) => key !== 'credentials');
  }, true);
}
async function submit() {
  if (!selection.value.length || busy.value) return;
  const revision = uploadRevision;
  await run(async () => {
    if (mode.value === 'restore') {
      const archive = encoded.value;
      if (!reviewedPlan.value) {
        const requestedFields = selectedFields.value;
        const prepared = await api.process(
          'preview',
          archive,
          selection.value,
          replacements.value,
          requestedFields,
        );
        if (revision !== uploadRevision) return;
        refreshSectionFields(prepared);
        const fieldMaskChanged = Object.entries(requestedFields).some(([key, before]) => {
          const after = selectedFields.value[key] ?? [];
          return before.length !== after.length || before.some((name) => !after.includes(name));
        });
        const known = new Map(preview.value?.conflicts.map((row) => [row.token, row.revision]));
        const changedConflicts = prepared.conflicts.filter(
          (row) => known.get(row.token) !== row.revision,
        );
        // Keep choices from discovery for sections the user may reselect.
        const current = new Map(preview.value?.conflicts.map((row) => [row.token, row]));
        for (const row of current.values())
          if (selection.value.includes(row.section)) current.delete(row.token);
        for (const row of prepared.conflicts) current.set(row.token, row);
        if (preview.value) preview.value.conflicts = [...current.values()];
        for (const row of changedConflicts) delete replacements.value[row.token];
        selectionIssues.value = prepared.issues;
        previewRequestId.value = prepared.correlationId;
        changedChoices.value = fieldMaskChanged || changedConflicts.length > 0;
        if (!prepared.issues.length && !changedChoices.value) reviewedPlan.value = prepared;
        return;
      }
      reviewedPlan.value = undefined;
      const restoresPreferences = selection.value.includes('preferences');
      const result = await api.process(
        'restore',
        archive,
        selection.value,
        replacements.value,
        selectedFields.value,
      );
      if (restoresPreferences) void queryClient.invalidateQueries({ queryKey: keys.preferences });
      if (revision !== uploadRevision) return;
      restored.value = { changed: result.changedRecords, skipped: result.skippedConflicts };
      preview.value = undefined;
      selection.value = [];
      file.value = undefined;
      encoded.value = '';
    } else {
      const blob = await api.export(selection.value);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'mp-crm-' + new Date().toISOString().slice(0, 10) + '.zip';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  });
}
</script>
<template>
  <div class="page page--form">
    <PageHeader
      :title="t('backupTitle')"
      :breadcrumbs="[{ label: t('settings'), to: namedRoute(routeNames.settings) }]"
    />
    <div class="panel space-y-4">
      <div class="flex flex-wrap gap-2">
        <UButton
          v-for="tab in ['export', 'restore'] as const"
          :key="tab"
          :variant="mode === tab ? 'solid' : 'outline'"
          :disabled="busy"
          @click="selectMode(tab)"
          >{{ t('backupMode_' + tab) }}</UButton
        >
      </div>
      <UFileUpload
        v-if="mode === 'restore'"
        :model-value="file"
        accept=".zip"
        :ui="{
          base: 'data-[dragging=true]:bg-primary/15 data-[dragging=true]:ring-2 data-[dragging=true]:ring-primary',
        }"
        variant="area"
        :label="t('backupChooseZip')"
        :disabled="busy"
        @update:model-value="upload"
      >
        <template #file-leading="{ file: selectedFile }">
          <span
            class="max-w-full break-all px-8 py-4 text-center text-lg font-semibold text-toned"
            >{{ selectedFile.name }}</span
          >
        </template>
      </UFileUpload>
      <ErrorState
        v-if="error && canRetryRead"
        :error="error"
        @retry="mode === 'export' ? load() : upload(file)"
      />
      <ErrorState v-else-if="error" :error="error" />
      <p v-if="restored !== undefined" role="status">
        {{ t('backupRestored') }} {{ restored.changed }} · {{ t('backupSkipped') }}
        {{ restored.skipped }}
      </p>
      <fieldset v-if="sections.length" class="space-y-3" :disabled="busy">
        <UCheckbox
          v-if="ordinarySections.length"
          :label="t('backupSelectAllOrdinary')"
          :model-value="
            !selectedOrdinary
              ? false
              : selectedOrdinary === ordinarySections.length
                ? true
                : 'indeterminate'
          "
          @update:model-value="toggleOrdinary"
        />
        <div v-for="row in ordinarySections" :key="row.key" class="border-t border-default pt-2">
          <UCheckbox
            :label="title(row.key) + (row.count === undefined ? '' : ' (' + row.count + ')')"
            :model-value="selection.includes(row.key)"
            @update:model-value="toggle(row.key, $event === true)"
          />
          <p
            v-if="mode === 'restore' && row.key === 'workflows' && selection.includes(row.key)"
            class="ml-6 text-sm text-muted"
          >
            {{ t('backupWorkflowAuthority') }}
          </p>
          <p v-if="row.dependencies?.length" class="ml-6 text-sm text-muted">
            {{ t('backupLinkedRecords') }}
            {{ row.dependencies.map((dep) => entity(dep.slice(8))).join(', ') }}
          </p>
          <UCollapsible
            :unmount-on-hide="false"
            v-if="row.fields?.length"
            class="ml-6 mt-1 text-sm text-muted"
          >
            <template #default="{ open }">
              <UButton
                type="button"
                size="md"
                color="neutral"
                variant="ghost"
                :icon="open ? 'i-tabler-chevron-up' : 'i-tabler-chevron-down'"
                :label="t('backupObjectFields')"
              />
            </template>
            <template #content>
              <div
                role="group"
                :aria-label="t('backupObjectFields')"
                class="grid gap-1 py-2 sm:grid-cols-2"
              >
                <UCheckbox
                  v-for="name in row.fields"
                  :key="name"
                  :label="field(row.key.slice(8), name)"
                  :disabled="row.required?.includes(name)"
                  :model-value="
                    fieldSelection[row.key]?.includes(name) ||
                    row.required?.includes(name) ||
                    fieldSelection[row.key] === undefined
                  "
                  @update:model-value="
                    toggleField(row.key, row.fields ?? [], row.required, name, $event === true)
                  "
                />
              </div>
            </template>
          </UCollapsible>
        </div>
        <UCheckbox
          v-if="credentials"
          class="border-t border-default pt-2"
          :label="title(credentials.key)"
          :description="credentialsDescription"
          :aria-description="credentialsDescription"
          :model-value="selection.includes(credentials.key)"
          @update:model-value="toggle(credentials.key, $event === true)"
        />
      </fieldset>
      <ul v-if="visibleIssues.length" role="alert" class="list-disc ps-5 text-sm text-error">
        <li v-for="(issue, index) in visibleIssues" :key="index">
          {{ issueMessage(issue) }}
        </li>
      </ul>
      <p v-if="issueRequestId" class="text-sm break-all text-muted">
        {{ uiText('backupIssueCorrelation', issueRequestId) }}
      </p>
      <p v-if="changedChoices" role="status">{{ t('backupReviewChanges') }}</p>
      <fieldset v-if="replacementConflicts.length" :disabled="busy" class="space-y-2">
        <legend>{{ t('backupReplaceConflicts') }}</legend>
        <p class="text-sm text-muted">{{ t('backupReplaceConflictsHelp') }}</p>
        <UCheckbox
          v-for="conflict in replacementConflicts"
          :key="conflict.token"
          :label="conflict.label"
          :description="conflict.description"
          :aria-description="conflict.description"
          :model-value="!!replacements[conflict.token]"
          @update:model-value="
            $event
              ? (replacements[conflict.token] = conflict.revision)
              : delete replacements[conflict.token]
          "
        />
      </fieldset>
      <section v-if="reviewedPlan" class="space-y-2" :aria-label="t('backupPlanTitle')">
        <h2 class="font-semibold">{{ t('backupPlanTitle') }}</h2>
        <table class="w-full text-start text-sm">
          <thead>
            <tr>
              <th scope="col" class="text-start">{{ t('backupPlanSection') }}</th>
              <th scope="col">{{ t('backupPlanCreate') }}</th>
              <th scope="col">{{ t('backupPlanUpdate') }}</th>
              <th scope="col">{{ t('backupPlanKeep') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in reviewedPlan.sections" :key="row.key">
              <th scope="row" class="text-start">{{ title(row.key) }}</th>
              <td class="text-center">{{ row.created }}</td>
              <td class="text-center">{{ row.updated }}</td>
              <td class="text-center">{{ row.kept }}</td>
            </tr>
          </tbody>
        </table>
        <p v-if="reviewedPlan.excludedSections?.length" class="text-sm text-muted">
          {{ uiText('backupPlanExcluded', reviewedPlan.excludedSections.map(title).join(', ')) }}
        </p>
      </section>
      <UButton :loading="busy" :disabled="!selection.length || busy" @click="submit">{{
        t(
          mode === 'export'
            ? 'backupDownload'
            : reviewedPlan
              ? 'backupRestoreSelected'
              : 'backupPreviewSelected',
        )
      }}</UButton>
    </div>
  </div>
</template>
