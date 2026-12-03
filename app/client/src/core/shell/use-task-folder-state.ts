import { usePreferences } from '@core/preferences/use-preferences';

export function useTaskFolderState(kind: 'list' | 'crm' | 'resource') {
  const preferences = usePreferences();
  const key = (id: string) => (kind === 'crm' ? id : `tasks:${kind}:${id}`);
  function isOpen(id: string, fallback: boolean) {
    return preferences.values.value.sidebarFolders?.[key(id)] ?? fallback;
  }
  function setOpen(id: string, open: boolean) {
    preferences.writer.patch({
      sidebarFolders: { ...preferences.values.value.sidebarFolders, [key(id)]: open },
    });
  }
  return { isOpen, setOpen };
}
