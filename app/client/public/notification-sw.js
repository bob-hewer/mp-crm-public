const requestOptions = { credentials: 'same-origin', cache: 'no-store' };
const applicationName = 'MP CRM';
async function loadPreferences() {
  const response = await fetch('/api/ui/preferences', requestOptions);
  return { status: response.status, values: response.ok ? (await response.json()).values : null };
}

async function refreshBadge({ status, values }) {
  if (!('setAppBadge' in self.navigator && 'clearAppBadge' in self.navigator)) return;
  if (status === 401 || status === 403) {
    await self.navigator.clearAppBadge();
    return;
  }
  if (status >= 400) return;
  if (!values || values.notifications?.badge === false) {
    await self.navigator.clearAppBadge();
    return;
  }
  const inbox = await fetch('/api/notifications', requestOptions);
  if (inbox.status === 401 || inbox.status === 403) {
    await self.navigator.clearAppBadge();
    return;
  }
  if (!inbox.ok) return;
  const { unreadCount } = await inbox.json();
  if (!Number.isSafeInteger(unreadCount) || unreadCount < 0) return;
  if (unreadCount > 0) await self.navigator.setAppBadge(unreadCount);
  else await self.navigator.clearAppBadge();
}

async function notificationText(preferences) {
  try {
    const { values } = await preferences;
    if (values) {
      const locale = typeof values.language === 'string' ? values.language : 'en';
      const response = await fetch(
        '/api/ui/translations/' + encodeURIComponent(locale),
        requestOptions,
      );
      if (response.ok) {
        const { common } = await response.json();
        const title = common?.['ui.notificationPushTitle'];
        const body = common?.['ui.notificationPushBody'];
        return {
          title: typeof title === 'string' && title.trim() ? title : applicationName,
          body: typeof body === 'string' ? body : undefined,
        };
      }
    }
  } catch {
    // Delivery still works when preferences or translations cannot be fetched.
  }
  return { title: applicationName };
}

self.addEventListener('push', (event) => {
  const preferences = loadPreferences();
  event.waitUntil(
    Promise.allSettled([
      preferences.then(refreshBadge),
      notificationText(preferences).then(({ title, body }) => {
        return self.registration.showNotification(title, {
          ...(body ? { body } : {}),
          icon: '/mp-crm-192.png',
          tag: 'mp-crm-notifications',
        });
      }),
    ]),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const crm = windows.find((client) => new URL(client.url).origin === self.location.origin);
      if (crm) await crm.focus();
      else await self.clients.openWindow('/');
    })(),
  );
});
