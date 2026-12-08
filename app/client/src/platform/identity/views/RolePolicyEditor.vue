<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, ref, watch } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import PermissionScope from '@core/ui/PermissionScope.vue';
import type { Permission } from '../application/access-api';
import { visibleScopes, readScope, constrainPermissions } from '../application/permission-options';
import { identityPort } from '../ports';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import { useIdentityInvalidation } from '../application/use-identity-invalidation';
import LoadingState from '@core/ui/LoadingState.vue';
import ErrorState from '@core/ui/ErrorState.vue';
const uiText = useUiText();
const props = defineProps<{
  roleId: string;
  readonly?: boolean;
}>();
const emit = defineEmits<{
  dirty: [value: boolean];
}>();
const api = requireInjection(identityPort).access;
const labels = useLabels();
const invalidate = useIdentityInvalidation();
const query = useQuery({
  queryKey: computed(() => ['identity', 'policy', props.roleId]),
  queryFn: ({ signal }) => api.policy(props.roleId, signal),
});
const catalogue = useQuery({
  queryKey: ['identity', 'role-catalogue'],
  queryFn: ({ signal }) => api.catalogue(signal),
});
const rows = ref<Permission[]>([]);
const revision = ref<number>();
const baseline = ref('');
const busy = ref(false);
const saveState = ref<'idle' | 'pending' | 'saving' | 'saved' | 'error'>('idle');
const saveError = ref<unknown>('');
const editing = ref(false);
const expanded = ref(new Set<string>());
const moduleChoices = [
  {
    get label() {
      return translateUi('identityNoAccess');
    },
    value: 'none',
  },
  {
    get label() {
      return translateUi('identityTasksOnly');
    },
    value: 'tasks',
  },
  {
    get label() {
      return translateUi('identityCRMAndTasks');
    },
    value: 'crm',
  },
];
const roleModule = computed(() =>
  current('$admin.crm', null, 'read') === 'all'
    ? 'crm'
    : current('$admin.tasks', null, 'read') === 'all'
      ? 'tasks'
      : 'none',
);
function setRoleModule(value: unknown) {
  change('$admin.crm', null, 'read', value === 'crm' ? 'all' : 'inherit');
  change('$admin.tasks', null, 'read', value === 'tasks' ? 'all' : 'inherit');
}
const administration = computed(
  () =>
    catalogue.data.value?.capabilities.filter(({ key }) => key !== 'tasks' && key !== 'crm') ?? [],
);
const actions = [
  'read',
  'create',
  'update',
  'delete',
  'archive',
  'restore',
  'relate',
  'assign',
  'read_feed',
  'comment',
  'attach',
] as const;
function load() {
  if (query.data.value) {
    rows.value = query.data.value.permissions.map((rule) => ({ ...rule }));
    revision.value = query.data.value.policyRevision;
    baseline.value = JSON.stringify(rows.value);
  }
}
watch(
  query.data,
  () => {
    if (
      revision.value === undefined ||
      (!busy.value && JSON.stringify(rows.value) === baseline.value)
    )
      load();
  },
  { immediate: true },
);
const unsupportedRules = computed(() =>
  rows.value.filter((rule) => {
    if (!rule.objectKey.startsWith('$admin.')) return false;
    const capability = catalogue.data.value?.capabilities.find(
      (item) => `$admin.${item.key}` === rule.objectKey,
    );
    return capability && !capability.actions.includes(rule.action);
  }),
);
function removeUnsupportedRules() {
  rows.value = rows.value.filter((rule) => !unsupportedRules.value.includes(rule));
}
const dirty = computed(() => JSON.stringify(rows.value) !== baseline.value);
watch(dirty, (value) => emit('dirty', value));
function current(objectKey: string, fieldKey: string | null, action: Permission['action']) {
  return (
    rows.value.find(
      (r) => r.objectKey === objectKey && r.fieldKey === fieldKey && r.action === action,
    )?.scope ??
    (fieldKey
      ? action === 'update' && readScope(rows.value, objectKey, fieldKey) === 'denied'
        ? 'denied'
        : 'inherit'
      : 'denied')
  );
}
function change(
  objectKey: string,
  fieldKey: string | null,
  action: Permission['action'],
  value: unknown,
) {
  rows.value = rows.value.filter(
    (r) => !(r.objectKey === objectKey && r.fieldKey === fieldKey && r.action === action),
  );
  if (value !== 'inherit')
    rows.value.push({ objectKey, fieldKey, action, scope: value as Permission['scope'] });
  rows.value = constrainPermissions(rows.value);
}
function startEditing() {
  rows.value = constrainPermissions(rows.value);
  editing.value = true;
}
function toggle(key: string) {
  const next = new Set(expanded.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  expanded.value = next;
}
function items(
  action: Permission['action'],
  field: boolean,
  system: boolean,
  object?: { ownerField: string | null; groupField: string | null },
  objectKey?: string,
  fieldKey: string | null = null,
) {
  const read =
    editing.value && objectKey
      ? field && action === 'read'
        ? readScope(rows.value, objectKey, null) === 'denied'
          ? 'denied'
          : 'all'
        : readScope(rows.value, objectKey, fieldKey)
      : 'all';
  return [
    ...(field && !(action === 'update' && read === 'denied')
      ? [{ value: 'inherit', label: translateUi('settingsByObject') }]
      : []),
    ...visibleScopes(action, field, system, read, object).map((value) => ({
      value,
      label: labels.t(value),
    })),
  ];
}
async function save() {
  if (props.readonly || revision.value === undefined || busy.value || unsupportedRules.value.length)
    return false;
  busy.value = true;
  saveState.value = 'saving';
  saveError.value = '';
  try {
    const result = await api.savePolicy(props.roleId, revision.value, rows.value);
    revision.value = result.policyRevision;
    baseline.value = JSON.stringify(rows.value);
    await invalidate();
    saveState.value = 'saved';
    editing.value = false;
    return true;
  } catch (error) {
    saveError.value = error;
    saveState.value = 'error';
    return false;
  } finally {
    busy.value = false;
  }
}
async function reload() {
  if (dirty.value) await save();
  if (dirty.value) return;
  await query.refetch();
  load();
}
function reset() {
  load();
  editing.value = false;
}
defineExpose({ save, busy, reset });
</script>
<template>
  <div class="space-y-4">
    <div class="flex justify-between items-center">
      <h3 class="font-semibold">{{ labels.t('permissions') }}</h3>
      <div class="flex gap-2">
        <UButton
          v-if="!editing && !readonly"
          color="neutral"
          variant="outline"
          icon="i-tabler-pencil"
          @click="startEditing"
          >{{ labels.t('edit') }}</UButton
        >
        <template v-else-if="editing">
          <UButton color="neutral" variant="ghost" :disabled="busy" @click="reset">{{
            labels.t('cancel')
          }}</UButton>
          <UButton :loading="busy" :disabled="unsupportedRules.length > 0" @click="save">{{
            labels.t('save')
          }}</UButton>
        </template>
      </div>
    </div>
    <ErrorState
      v-if="query.error.value || catalogue.error.value"
      :error="query.error.value ?? catalogue.error.value"
      @retry="reload"
    />
    <LoadingState v-else-if="!catalogue.data.value || revision === undefined" />
    <template v-else>
      <ErrorState v-if="saveState === 'error'" :error="saveError" @retry="save" />
      <div v-if="unsupportedRules.length" role="status" class="text-sm space-y-2">
        <p>
          {{ uiText('identityThisRoleContainsUnusedAdministrativePermissionsThey') }}
        </p>
        <ul>
          <li v-for="rule in unsupportedRules" :key="`${rule.objectKey}.${rule.action}`">
            {{
              catalogue.data.value.capabilities.find(
                (item) => `$admin.${item.key}` === rule.objectKey,
              )?.label
            }}
            · {{ labels.t(rule.action) }}
          </li>
        </ul>
        <UButton v-if="editing" color="neutral" variant="outline" @click="removeUnsupportedRules">{{
          uiText('identityRemoveUnusedPermissions')
        }}</UButton>
      </div>
      <UFormField
        class="flex flex-wrap items-center gap-3 font-semibold"
        :label="uiText('identityModuleAccess')"
      >
        <USelect
          :aria-label="uiText('identityModuleAccess')"
          :items="moduleChoices"
          :model-value="roleModule"
          :disabled="!editing || busy"
          @update:model-value="setRoleModule"
        />
      </UFormField>
      <h4 class="font-semibold">{{ uiText('administration') }}</h4>
      <div class="data-surface table-scroll permission-matrix permission-matrix--administration">
        <table style="--permission-columns: 4">
          <thead>
            <tr>
              <th>{{ uiText('identitySection') }}</th>
              <th v-for="action in actions.slice(0, 4)" :key="action">
                {{
                  labels.t(
                    action === 'create'
                      ? 'permissionCreate'
                      : action === 'update'
                        ? 'permissionUpdate'
                        : action === 'delete'
                          ? 'permissionDelete'
                          : action === 'archive'
                            ? 'permissionArchive'
                            : action === 'restore'
                              ? 'permissionRestore'
                              : action,
                  )
                }}
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="{ key, label, actions: supportedActions } in administration" :key="key">
              <td>
                {{ label
                }}<span v-if="!supportedActions.length" class="block text-xs text-muted">{{
                  uiText('identityUnavailable')
                }}</span>
              </td>
              <td v-for="action in actions.slice(0, 4)" :key="action">
                <span
                  v-if="!supportedActions.includes(action)"
                  :aria-label="uiText('identityOperationDoesNotApply')"
                  >—</span
                >
                <PermissionScope
                  v-else-if="editing"
                  :model-value="current(`$admin.${key}`, null, action)"
                  :items="items(action, false, true)"
                  :disabled="busy"
                  class="w-full"
                  @update:model-value="change(`$admin.${key}`, null, action, $event)"
                />
                <PermissionScope
                  v-else
                  :model-value="current(`$admin.${key}`, null, action)"
                  :items="items(action, false, true)"
                  readonly
                />
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <h4 class="font-semibold">{{ uiText('identityObjectsAndFields') }}</h4>
      <div class="data-surface table-scroll permission-matrix">
        <table :style="{ '--permission-columns': actions.length }">
          <thead>
            <tr>
              <th>{{ uiText('identityObjectField') }}</th>
              <th v-for="action in actions" :key="action">
                {{
                  labels.t(
                    action === 'create'
                      ? 'permissionCreate'
                      : action === 'update'
                        ? 'permissionUpdate'
                        : action === 'delete'
                          ? 'permissionDelete'
                          : action === 'archive'
                            ? 'permissionArchive'
                            : action === 'restore'
                              ? 'permissionRestore'
                              : action,
                  )
                }}
              </th>
            </tr>
          </thead>
          <tbody v-for="object in catalogue.data.value.objects" :key="object.key">
            <tr>
              <td>
                <UButton
                  color="neutral"
                  variant="ghost"
                  :icon="
                    expanded.has(object.key) ? 'i-tabler-chevron-down' : 'i-tabler-chevron-right'
                  "
                  class="permission-matrix__object"
                  :aria-expanded="expanded.has(object.key)"
                  @click="toggle(object.key)"
                  >{{ labels.entity(object.key) }}</UButton
                >
              </td>
              <td v-for="action in actions" :key="action">
                <span v-if="object.persistence !== 'physical' && action !== 'read'">—</span>
                <PermissionScope
                  v-else-if="editing"
                  :model-value="current(object.key, null, action)"
                  :items="
                    items(action, false, object.persistence !== 'physical', object, object.key)
                  "
                  :disabled="busy"
                  class="w-full"
                  @update:model-value="change(object.key, null, action, $event)"
                />
                <PermissionScope
                  v-else
                  :model-value="current(object.key, null, action)"
                  :items="
                    items(action, false, object.persistence !== 'physical', object, object.key)
                  "
                  readonly
                />
              </td>
            </tr>
            <template v-if="expanded.has(object.key)">
              <tr
                v-for="field in object.fields.filter((f) => !f.key.startsWith('$'))"
                :key="field.key"
                class="permission-matrix__field"
              >
                <td>{{ labels.field(object.key, field.key) }}</td>
                <td v-for="action in actions" :key="action">
                  <span
                    v-if="
                      !['read', 'update'].includes(action) ||
                      (object.persistence !== 'physical' && action !== 'read')
                    "
                    >—</span
                  >
                  <PermissionScope
                    v-else-if="editing"
                    :model-value="current(object.key, field.key, action)"
                    :items="
                      items(
                        action,
                        true,
                        object.persistence !== 'physical',
                        undefined,
                        object.key,
                        field.key,
                      )
                    "
                    :disabled="busy"
                    class="w-full"
                    @update:model-value="change(object.key, field.key, action, $event)"
                  />
                  <PermissionScope
                    v-else
                    :model-value="current(object.key, field.key, action)"
                    :items="
                      items(
                        action,
                        true,
                        object.persistence !== 'physical',
                        undefined,
                        object.key,
                        field.key,
                      )
                    "
                    readonly
                  />
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>
    </template>
  </div>
</template>
