// The server sends an empty wake-up. Never read a payload or put record,
// user or inbox details on a lock screen.
const inbox = 'mpcrm:inbox'
const options = { credentials: 'same-origin', cache: 'no-store' }

async function windows() {
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  return clients.filter(client => {
    const url = new URL(client.url)
    return url.origin === self.location.origin && (url.pathname === '/crm' || url.pathname.startsWith('/crm/'))
  })
}

async function refreshBadge() {
  const browser = self.navigator
  if (!browser.setAppBadge || !browser.clearAppBadge) return
  const preferences = await fetch('/api/web/workspace', options)
  if (preferences.status === 401 || preferences.status === 403) return browser.clearAppBadge()
  if (!preferences.ok) return
  const snapshot = await preferences.json()
  const personal = snapshot.personal?.values
  const notifications = personal && Object.hasOwn(personal, 'notifications')
    ? personal.notifications : snapshot.workspace?.values?.notifications
  if (notifications?.badge === false) return browser.clearAppBadge()
  const response = await fetch('/api/web/notifications?limit=1', options)
  if (response.status === 401 || response.status === 403) return browser.clearAppBadge()
  if (!response.ok) return
  const { unread } = await response.json()
  if (Number.isSafeInteger(unread) && unread >= 0) {
    return unread ? browser.setAppBadge(unread) : browser.clearAppBadge()
  }
}

self.addEventListener('push', event => {
  event.waitUntil(Promise.allSettled([
    self.registration.showNotification('MP CRM', { tag: 'mpcrm-inbox' }),
    refreshBadge(),
    windows().then(list => list.forEach(client => client.postMessage({ type: inbox }))),
  ]))
})

self.addEventListener('notificationclick', event => {
  event.notification.close()
  event.waitUntil(windows().then(list => {
    const client = list.find(window => window.focused) ?? list[0]
    if (!client) return self.clients.openWindow('/crm')
    client.postMessage({ type: inbox })
    return client.focus()
  }))
})
