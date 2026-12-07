import { Icon, type IconifyIcon } from '@iconify/vue/offline';
import { defineComponent, h } from 'vue';

export function renderLocalIcon(name: string, icon: IconifyIcon, size: number, stroke: number) {
  return h(Icon, {
    icon,
    width: size,
    height: size,
    'stroke-width': stroke,
    class: ['tabler-icon', `tabler-icon-${name}`],
    'aria-hidden': 'true',
  });
}

export function localIconComponent(name: string, icon: IconifyIcon) {
  return defineComponent({
    props: {
      size: { type: Number, default: 24 },
      strokeWidth: { type: Number, default: 2 },
    },
    setup(props) {
      return () => renderLocalIcon(name, icon, props.size, props.strokeWidth);
    },
  });
}
