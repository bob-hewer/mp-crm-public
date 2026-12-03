<script setup lang="ts">
import { translateUi } from '@core/i18n/ui-text';

import { computed, ref, watch } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UBadge from '@nuxt/ui/components/Badge.vue';
import PermissionScope from '@core/ui/PermissionScope.vue';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import { useNotifications } from '@core/ui/use-notifications';
import LoadingState from '@core/ui/LoadingState.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import {
  configurationPort,
  type ObjectAccessAction,
  type ObjectAccessPermission,
  type ObjectAccessPolicy,
  type ObjectAccessRole,
  type ObjectAccessScope,
} from '../ports';

const props = defineProps<{
  objectKey: string;
  system?: boolean;
  fieldKey?: string;
  ownerField?: string;
  groupField?: string;
}>();
const api = requireInjection(configurationPort).access;
const labels = useLabels();
const notices = useNotifications();
const editing = ref(false);
const actions = computed<readonly ObjectAccessAction[]>(() =>
  props.fieldKey
    ? ['read', 'create', 'update', 'delete']
    : [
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
      ],
);
type RoleRow = ObjectAccessRole & ObjectAccessPolicy;

const query = useQuery({
  queryKey: computed(() => ['configuration', 'object-access', props.objectKey, props.fieldKey]),
  queryFn: async ({ signal }) => {
    const roles = await api.roles(signal);
    return Promise.all(
      roles.map(async (role): Promise<RoleRow> => ({
        ...role,
        ...(await api.policy(role.id, signal)),
      })),
    );
  },
});
const rows = ref<RoleRow[]>([]);
const busy = ref(new Set<string>());
watch(
  query.data,
  (value) => {
    if (value)
      rows.value = value.map((row) => ({
        ...row,
        permissions: row.permissions.map((rule) => ({ ...rule })),
      }));
  },
  { immediate: true },
);

function current(row: RoleRow, action: ObjectAccessAction): ObjectAccessScope | 'inherit' {
  return (
    row.permissions.find(
      (rule) =>
        rule.objectKey === props.objectKey &&
        rule.action === action &&
        rule.fieldKey === (props.fieldKey ?? null),
    )?.scope ?? (props.fieldKey ? 'inherit' : 'denied')
  );
}

function scopeItems(action: ObjectAccessAction) {
  const values: ObjectAccessScope[] =
    props.fieldKey || props.system || action === 'assign'
      ? ['denied', 'all']
      : ['denied', 'own', 'group', 'all'];
  return [
    ...(props.fieldKey ? [{ value: 'inherit', label: translateUi('settingsByObject') }] : []),
    ...values
      .filter(
        (scope) =>
          (scope !== 'own' || !!props.ownerField) && (scope !== 'group' || !!props.groupField),
      )
      .map((value) => ({ value, label: labels.t(value) })),
  ];
}

async function change(row: RoleRow, action: ObjectAccessAction, value: unknown) {
  const scope = String(value) as ObjectAccessScope;
  if (busy.value.has(row.id) || scope === current(row, action)) return;
  const key = row.id;
  busy.value = new Set([...busy.value, key]);
  const replacement: ObjectAccessPermission = {
    objectKey: props.objectKey,
    action,
    scope,
    fieldKey: props.fieldKey ?? null,
  };
  const permissions = [
    ...row.permissions.filter(
      (rule) =>
        !(
          rule.objectKey === props.objectKey &&
          rule.action === action &&
          rule.fieldKey === (props.fieldKey ?? null)
        ),
    ),
    ...(String(value) === 'inherit' ? [] : [replacement]),
  ];
  try {
    const saved = await api.savePolicy(row.id, row.policyRevision, permissions);
    row.permissions = permissions;
    for (const item of rows.value) item.policyRevision = saved.policyRevision;
    notices.success();
  } catch (error) {
    notices.error(error);
    await query.refetch();
  } finally {
    const next = new Set(busy.value);
    next.delete(key);
    busy.value = next;
  }
}
</script>

<template>
  <ErrorState v-if="query.error.value" :error="query.error.value" @retry="query.refetch()" />
  <LoadingState v-else-if="query.isPending.value" />
  <section v-else class="data-surface fields-surface">
    <div class="section-heading table-section-heading">
      <div>
        <h2>{{ labels.t('objectAccess') }}</h2>
        <p class="mt-1 mb-0 text-xs text-muted">{{ labels.t('objectAccessHelp') }}</p>
      </div>
      <UButton color="neutral" variant="outline" @click="editing = !editing">{{
        labels.t(editing ? 'close' : 'edit')
      }}</UButton>
    </div>
    <div v-if="rows.length" class="table-scroll permission-matrix">
      <table :style="{ '--permission-columns': actions.length }">
        <thead>
          <tr>
            <th>{{ labels.t('roles') }}</th>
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
        <tbody>
          <tr v-for="row in rows" :key="row.id">
            <td>
              <div class="flex items-center gap-2">
                <strong>{{ row.label }}</strong>
                <UBadge v-if="row.disabled" color="neutral" variant="soft" size="sm">
                  {{ labels.t('disabled') }}
                </UBadge>
              </div>
            </td>
            <td v-for="action in actions" :key="action" class="min-w-36">
              <span v-if="system && action !== 'read'">—</span>
              <PermissionScope
                v-else-if="!editing"
                :model-value="current(row, action)"
                :items="scopeItems(action)"
                readonly
              />
              <PermissionScope
                v-else
                :model-value="current(row, action)"
                :items="scopeItems(action)"
                :disabled="busy.size > 0"
                class="w-full"
                @update:model-value="change(row, action, $event)"
              />
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-else class="empty-inline">{{ labels.t('empty') }}</p>
  </section>
</template>
