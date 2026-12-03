<script lang="ts">
export default { render: () => null };
</script>
<script setup lang="ts">
import { getCurrentInstance, onBeforeUnmount, watch } from 'vue';
import { useNotifications } from './use-notifications';
const props = defineProps<{
  error: unknown;
  revision?: number;
}>();
const emit = defineEmits<{
  retry: [];
}>();
const notices = useNotifications();
const hasRetry = Boolean(getCurrentInstance()?.vnode.props?.['onRetry']);
let alive = true;
onBeforeUnmount(() => {
  alive = false;
});
watch(
  () => [props.error, props.revision] as const,
  ([error]) => {
    if (error === undefined || error === null || error === '') return;
    notices.error(error, {
      retry: hasRetry ? () => emit('retry') : undefined,
      retryAvailable: () => alive,
    });
  },
  { immediate: true },
);
</script>
