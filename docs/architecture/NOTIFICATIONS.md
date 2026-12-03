# Notifications

[User notifications](../../app/server/src/mp_crm/core/execution/user_notifications.py) are recipient-scoped durable entries. Their kinds cover task reminders and digests, workflow requests, resource conflicts and record feed events. The [notification API](../../app/server/src/mp_crm/api/notification_routes.py) lists the current user's eligible entries and records acknowledgment or read-all state. Task assignment acknowledgment belongs to the separate [task record API](../../app/server/src/mp_crm/api/record_routes.py).

Categories and preference filters control presentation and delivery. A recipient's current access is considered when a notification references a record. The client refreshes relevant state and may show it through the shared notification host.

[Web Push](../../app/server/src/mp_crm/api/push_routes.py) manages browser subscriptions and optional delivery configuration. [Push workers](../../app/server/src/mp_crm/workers/push.py) deliver asynchronously. The stored notification remains the application's read-state source.
