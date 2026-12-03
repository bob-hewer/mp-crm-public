<script setup lang="ts">
import type { RecordEnvelope } from '@core/records/contracts';
import { useSession } from '@core/auth/use-session';
import UserContactField from './UserContactField.vue';
import BindingsEditor from './BindingsEditor.vue';
import InvitationLinkField from './InvitationLinkField.vue';
import type { UserInvitation } from '../application/use-user-invitation';
defineProps<{ record: RecordEnvelope; invitation: UserInvitation }>();
const emit = defineEmits<{
  saved: [record: RecordEnvelope];
}>();
const session = useSession();
</script>
<template>
  <section v-if="session.administrativeAccess('users', 'update')" class="space-y-5 p-4">
    <UserContactField :record="record" @saved="emit('saved', $event)" />
    <InvitationLinkField :invitation="invitation" />
    <BindingsEditor :address="{ kind: 'users', id: record.id, relation: 'groups' }" />
    <BindingsEditor :address="{ kind: 'users', id: record.id, relation: 'roles' }" />
  </section>
</template>
