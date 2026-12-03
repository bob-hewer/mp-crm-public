import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../../public/notification-sw.js', import.meta.url), 'utf8');

for (const [label, preferences, inbox, expected] of [
  ['shows unread items', { values: {} }, { unreadCount: 54 }, 54],
  ['clears a disabled badge', { values: { notifications: { badge: false } } }, null, 0],
  ['clears a signed-out badge', null, null, 0],
  ['clears a read inbox', { values: {} }, { unreadCount: 0 }, 0],
]) {
  test('incoming push ' + label, async () => {
    const events = new Map();
    const badges = [];
    const notices = [];
    const urls = [];
    const self = {
      addEventListener: (type, listener) => events.set(type, listener),
      registration: { showNotification: (title, options) => notices.push([title, options.body]) },
      navigator: { setAppBadge: (count) => badges.push(count), clearAppBadge: () => badges.push(0) },
    };
    const fetch = async (url, options) => {
      urls.push(url);
      assert.equal(options.credentials, 'same-origin');
      const body =
        url === '/api/ui/preferences'
          ? preferences
          : url === '/api/ui/translations/en'
            ? {
                common: {
                  'ui.notificationPushTitle': 'CRM workspace',
                  'ui.notificationPushBody': 'Localized CRM notification',
                },
              }
            : inbox;
      return { status: body ? 200 : 401, ok: !!body, json: async () => body };
    };
    runInNewContext(source, { self, fetch });
    let pending;
    events.get('push')({ data: null, waitUntil: (promise) => { pending = promise; } });
    await pending;
    assert.deepEqual(notices, [
      preferences ? ['CRM workspace', 'Localized CRM notification'] : ['MP CRM', undefined],
    ]);
    assert.deepEqual(badges, [expected]);
    assert.equal(urls.includes('/api/notifications'), !!inbox);
  });
}
