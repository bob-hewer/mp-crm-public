# Collaboration

[Record conversations](../../app/server/src/mp_crm/core/collaboration/conversations.py) expose comments and a record-scoped activity feed. The feed can combine comments and change events where the object enables it. The collaboration API authorizes the target record and operation before projecting or recording activity.

[Client collaboration](../../app/client/src/core/collaboration) uses actor-aware read and write adapters. Feed and comment queries are refreshed when their source scope changes. Attachments use the separate [file lifecycle](FILES.md), and favorite-record events may feed [notifications](NOTIFICATIONS.md).

Use the existing record and field projections for author references or changed values shown in the feed, preserving their access boundaries.
