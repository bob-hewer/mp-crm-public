<script lang="ts">
import { defineComponent, watch } from 'vue';
import {
  injectDateFieldRootContext,
  injectDateRangeFieldRootContext,
  injectTimeFieldRootContext,
} from 'reka-ui';

export default defineComponent({
  props: { range: Boolean, time: Boolean },
  emits: {
    incomplete: () => true,
    partial: (_start: boolean, _end: boolean) => true,
  },
  setup(props, { emit }) {
    const segments = props.range
      ? Object.values(injectDateRangeFieldRootContext().segmentValues)
      : [
          props.time
            ? injectTimeFieldRootContext().segmentValues
            : injectDateFieldRootContext().segmentValues,
        ];
    // Reka updates the model only when the required segments are complete.
    watch(
      () =>
        segments.map((segment) => {
          const values = Object.values(segment.value);
          return values.some((value) => typeof value === 'number') && values.includes(null);
        }),
      (partial, previous) => {
        if (props.range) emit('partial', Boolean(partial[0]), Boolean(partial[1]));
        if (partial.some(Boolean) && !previous.some(Boolean)) emit('incomplete');
      },
      { flush: 'sync' },
    );
    return () => null;
  },
});
</script>
