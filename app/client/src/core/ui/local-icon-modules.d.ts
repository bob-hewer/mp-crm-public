declare module 'virtual:mp-crm-icons/eager' {
  import type { IconifyIcon } from '@iconify/vue/offline';
  export const icons: Readonly<Record<string, IconifyIcon>>;
}

declare module 'virtual:mp-crm-icons/markdown' {
  import type { IconifyIcon } from '@iconify/vue/offline';
  export const icons: Readonly<Record<string, IconifyIcon>>;
}

declare module 'virtual:mp-crm-icons/catalogue' {
  import type { IconifyIcon } from '@iconify/vue/offline';

  export const partitions: readonly {
    names: readonly string[];
    load: () => Promise<{ icons: Readonly<Record<string, IconifyIcon>> }>;
  }[];
}
