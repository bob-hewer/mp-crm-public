# Record discussions, favorites and the inbox in Go

The [browser handler](../../mp-backend/internal/api/web/collaboration.go) uses the current human session. The usual [origin and CSRF checks](../ARCHITECTURE.md#browser-and-integration-api-contracts) apply to all mutations. The browser never supplies a recipient account for inbox operations. These paths are relative to `/api/web`.

| Request | Result |
| --- | --- |
| `GET /records/{object}/{id}/comments` | Page of comments including replies |
| `POST /records/{object}/{id}/comments` | 201 with the posted comment or the original result for the same ID and content |
| `PATCH /records/{object}/{id}/comments/{commentId}` | 204 after updating text and formatting at the submitted comment version |
| `DELETE /records/{object}/{id}/comments/{commentId}?version=N` | 204 after removing a comment's content and preserving any replies |
| `PUT /records/{object}/{id}/favorite`, `DELETE /records/{object}/{id}/favorite` | 204 after adding or removing a personal favorite |
| `GET /favorites` | Page of record references with `object`, `recordId` and `createdAt` |
| `GET /notifications` | Page of inbox entries plus the unread count across all visible pages of the selected category |
| `POST /notifications/{id}/read`, `POST /notifications/{id}/dismiss` | 204 after marking an entry read or removing it from the visible inbox |
| `POST /notifications/read-all` | 204 after marking accessible entries read, optionally within one category |

GET requests accept `limit` from 1 to 100, default 50. Lists use descending creation time with a UUID tie breaker. Pass `nextCursor` unchanged as `before` to continue with the same filters. An absent cursor ends the list. Both inbox listing and read-all accept the optional query parameter `category` with values `mention`, `reply`, `favorite`, `task_assignment`, `task_reminder`, `task_digest` or `webhook_disabled`. Comment creation and editing accept JSON bodies up to 128 KiB. A new comment can include formatting, a reply target and mentions.

```json
{
  "id": "a9e5043c-e23f-482b-87fd-d2a23914d418",
  "text": "Please review the delivery date.",
  "format": [{"from": 18, "to": 31, "bold": true}],
  "replyTo": "dc5d4244-1746-4b89-b115-fb4f957244a5",
  "mentions": ["5c233fc1-fde5-4c65-994b-24d4db79998a"]
}
```

Generate a fresh UUID for each new comment. Keep it when retrying after a lost response. An ID reused by a different author, on another card or with different content returns 409. Invalid input returns 400, an inaccessible or missing reference returns 404, and a denied operation can return 403. Reload the current view before reconciling a conflict.

## Integration comments

The [integration handler](../../mp-backend/internal/api/recordhttp/comments.go) exposes the same discussion through `GET` and `POST /api/v1/records/{object}/{id}/comments`. The same handler serves `PATCH` and `DELETE` at the individual comment path on both APIs. The example above and the pagination and retry rules apply to both APIs. Send a single [Bearer API key](INTEGRATIONS.md#scopes-and-effective-access). The client supplies the comment UUID in `id`. The integration endpoint rejects the `Idempotency-Key` header.

Reading requires `records:read`. All comment mutations also require `records:write`. The API User owns comments it posts and can manage only its own comments. [Discovery](GO_OPENAPI.md) includes the operations allowed by the object's grants. The repository rechecks the key, its owner and [row permissions](#discussion-access-and-attachments) on every request, including retries. A private task list still restricts access to its tasks. The POST response includes the caller's own author ID. GET shows author IDs only for users visible to the reader, including API Users. Only active humans can receive mentions.

Supply nonblank `text` for integration posts. The browser owns comment file staging and download. The integration rejects `attachments` on input and omits attachment IDs from responses, even for keys with file scopes. A file-only browser comment has empty text in the integration feed. Favorites and the personal inbox require a browser session.

## Browser discussion

The [card discussion](../../mp-frontend/src/workspace/Discussion.tsx) supplies server messages and the signed-in user's identity to [CardComments](../../mp-frontend/src/ui/card/CardComments.tsx). It loads the newest page first and displays the thread in chronological order. A comment link or a jump to a reply's parent can load earlier pages until the message is found or the reader's visible history ends. The composer searches readable User records on `@`. It sends the distinct selected IDs separately from the text so user labels remain subject to current permissions. The workspace uses the same composer and formatting toolbar as the component gallery. The [adapter](../../mp-frontend/src/ui/card/comment-format.ts) flattens paragraphs and breaks to newlines, removes mention labels and adjusts formatting offsets after trimming a message with mentions. It rebuilds the supported marks for display. An unchanged retry retains its comment UUID and any successful upload receipts. After a conflict the user must refresh the discussion successfully before sending the preserved draft with a fresh UUID.

## Discussion access and attachments

The [record repository](../../mp-backend/internal/postgres/collaboration.go) checks the active card, row-level `read` and `read_feed` permissions in the same transaction. Posting, editing and deleting also require `comment`. Comments have independent identities and do not increment the edited card's version. Supply plain text up to 16 KiB in UTF-8. Blank text requires attachments. A new reply targets a live comment on the same card. The sender may mention up to 50 distinct readable human users. Reads filter `authorId` and `mentions` against current User permissions. Text is plain user content and must be rendered as text. HTML and Markdown in the text are literal.

The optional `format` array contains up to 256 ordered, non-overlapping runs. Each run covers a nonempty interval from `from` inclusive to `to` exclusive in Unicode code points of `text`. A run can combine `bold`, `italic`, `strike` and an `href`, or specify `code` alone. At least one mark is required. Links use absolute HTTP or HTTPS addresses with a host, without credentials, whitespace, control characters or backslashes. Each address is limited to 2048 UTF-8 bytes and their combined size to 16 KiB. These limits apply within the 128 KiB request body. Changes to the runs count as changes to the message for retries.

The [collaboration store](../../mp-backend/internal/postgres/collaboration_schema.go) keeps the runs in the nullable `body_format` JSONB column alongside the existing text. The standard migration adds missing formatting, version and status columns, preserving imported and plain comments as posted at version 1. An absent or empty array needs no stored formatting. Keeping the body independent lets plain-text readers and reply previews continue to use it without depending on editor-specific documents or interpreting markup.

In the browser the optional `attachments` array accepts up to 20 distinct IDs. The upload owner must have card-level `attach` plus `files/files` create and read access. The file service must first stage each accepted upload in `mpcrm_records.comment_uploads` with `file_id`, `record_id` and `owner_id`, leaving `comment_id` and `ordinal` null. Only this dedicated association permits binding. Use the [browser upload route](GO_ATTACHMENTS.md#stage-a-file) with `field=$comment` and the saved record ID. A generic file receipt or a UUID in a record field cannot authorize attachment. Posting claims all staged files in one transaction in input order. Any missing, previously bound or mismatched claim aborts the entire write. Readers without file access see no attachment IDs. Download must independently verify current access to the file and discussion.

## Editing and deleting

A page returns `canComment` and `canAttach` for the current reader. Each live comment can also grant `canEdit` and `canDelete`. A missing flag denies the action. Determine authorship before filtering User references. A human administrator can moderate another author's comments on accessible records. Every mutation rechecks access and ownership in its transaction. A comment with attachments requires the same attachment rights for deletion as for posting.

Submit `{"version":1,"text":"Corrected"}` with optional `format` to replace the body. Use the last observed comment version for editing or deletion. A stale version returns 409. An edit increments the version and preserves authorship, creation time, parent, mentions and attachments without repeating notifications. The browser marks a live comment above version 1 as edited and keeps a conflicting edit in the open editor.

Deletion clears text, formatting, mentions and inbox entries for the removed comment and detaches its uploads for [normal cleanup](GO_STORAGE.md#record-upload-cleanup). A parent with visible replies stays in chronological order with `deleted: true` and empty text. The client renders a localized deletion notice. The last reply's removal also hides any deleted ancestors left without visible replies. Hidden rows retain the UUID until record purge so a delayed POST cannot recreate the message.

## Delivery and freshness

The [inbox repository](../../mp-backend/internal/postgres/collaboration_inbox.go) checks each candidate recipient under their own live membership and the same published policy. The sender receives no self-notifications. One comment creates at most one entry per person. A direct mention takes priority over a reply to that person, then a favorite subscription. Record changes also notify eligible followers of favorites. The write, entry and any [Web Push jobs](GO_PUSH.md) commit together. Delivery checks run synchronously, so a large number of eligible followers increases write cost. A storage or enqueue failure rolls back the transaction.

A record entry exposes its ID, category, timestamps and record reference, with an optional comment ID. Load the card or discussion separately for current contents. The inbox carries no field names or values, usernames or comment text. Favorites require current read access. Inbox reads, counts, acknowledgments, read-all and pending push delivery additionally require current feed access. Revocation or trash hides the affected rows. Read-all does not acknowledge hidden entries. Permanent purge removes all discussion references through the record identity.

A [webhook outage](GO_WEBHOOKS.md#delivery-recovery) creates a bell entry for each active human administrator, including the publisher when eligible. The `webhook_disabled` entry returns `webhookId` and the current `webhookLabel` in place of a record reference. Reading or acknowledging it requires the current administrator grant. Removing the webhook removes those entries. This category has no Web Push or popup subscription.

The server updates a per-card token derived from the changed comment ID and version and a per-account revision inside the writing transaction. The payload-free `mpcrm_collaboration_changes` signal wakes live readers after commit. Readers compare the durable tokens under current access and refresh the corresponding lists. Reconnects can rebuild state from the HTTP endpoints even if signals were lost.
