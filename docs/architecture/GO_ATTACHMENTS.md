# Record files in the Go APIs

The browser uses `/api/web` with a session and the usual origin and CSRF checks. An integration uses `/api/v1` with its own bearer key. All paths below are relative to that prefix. [The same handlers](../../mp-backend/internal/core/storage/httpapi/attachments.go) implement both transports. A generic [storage transfer](GO_STORAGE.md) and a record attachment have separate lifecycles. Neither interface accepts the other's IDs for download or binding.

## Stage a file

Send one `POST /attachments?object=Asset&field=files&name=quote.pdf` per file with `Content-Type: application/octet-stream` and raw bytes. URL-encode the display name. It must contain 1–255 UTF-8 bytes without control characters or path separators. The [upload limit](GO_STORAGE.md) defaults to 200 MiB. A wrong content type returns 415 and an oversized file returns 413. Do not send a multipart body.

| Intended use | Extra query parameters | On save |
| --- | --- | --- |
| New record | None | Include the value in the create command for the same object and field. |
| Existing record | `recordId` | Send a versioned PATCH to that record. |
| Private creation form, browser only | `draftId` | Use the root draft UUID. Send the value in the draft PATCH and commit the draft in the usual way. |
| Comment, browser only | `object`, `recordId` and `field=$comment` | Send the IDs in [the new comment](GO_COLLABORATION.md#discussion-access-and-attachments). |
| Own avatar, browser only | `field=$avatar` and `name` alone | Use the avatar resource below. |

`draftId` and `recordId` are mutually exclusive. Staging returns HTTP 201 and a receipt. For example, an empty file can yield

```json
{
  "id": "efb08c13-034f-416a-b0a2-78bc4c05ab87",
  "name": "quote.pdf",
  "size": 0,
  "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "expiresAt": "2027-01-02T10:00:00Z"
}
```

For an `attachments` field submit the complete ordered array of unique IDs, including retained files. A versioned record update might contain

```json
{
  "version": 4,
  "values": {"files": ["efb08c13-034f-416a-b0a2-78bc4c05ab87"]}
}
```

Omitting the field leaves it untouched. Send `[]` to remove all files. Draft previews check each receipt. The [record transaction](../../mp-backend/internal/postgres/upload_binding.go) binds files only on successful save. Keep valid staged receipts across validation failures. Report `invalid_attachment` or `invalid_image` on the field. Refresh on `409 FILE_CONFLICT` before retrying. Never invent IDs to replace a lost receipt.

To embed a file, stage it against the actual `rich_text` field. Put its UUID in a [media node](FIELD_VALUES_GO.md#versioned-documents), for example `{"type":"media","attrs":{"kind":"video","fileId":"efb08c13-034f-416a-b0a2-78bc4c05ab87"}}`. The record transaction binds each distinct ID once. Moving a block or copying it inside the same field preserves the binding. Removing the last occurrence releases it for cleanup. Copying an ID to a different record or field cannot confer ownership. Stage a new file there with the required grants. Editing plain text without bindings requires no file grants. The existing draft expiry and discard rules apply to all uncommitted media.

## Images and avatars

For [avatars and covers in collections](GO_IMAGES.md#record-images-in-collections), use the returned variant ID. A thumbnail on a closed link needs [the source relation parameters](GO_IMAGES.md#avatars-on-closed-relations) on the byte download. Supply all three together. They apply only to `GET /attachments/{id}`.

For an image the receipt also contains `value`. Submit that entire object unchanged as the single field value. It contains `id` for the original and `image` with format, dimensions, crop and two PNG variants. Use `value.image.small.id` for a thumbnail and `value.image.preview.id` for a preview. Download each through the same authenticated route as the original. See [image geometry and limits](GO_IMAGES.md) before enabling the crop control.

Send `POST /attachments/{originalId}/crop` with `application/json`. Coordinates refer to the unrotated original in integer pixels.

```json
{"x": 20, "y": 30, "width": 320, "height": 240}
```

The 200 response contains a new receipt with the same original ID. Keep its exact `value` for this edit. The current record keeps its saved crop until the next successful PATCH. Canceling an edit can leave unused variants for automatic cleanup. Clear a record image with `null`.

`GET /profile/avatar` and `GET /profile/avatar/{userId}` return `{"value":null}` or the saved value in that property. To set your own avatar, send only the image value as the JSON body of `PUT /profile/avatar`. Use `DELETE /profile/avatar` to clear it. Both writes return 204.

## Expand the attachment tree

The browser can build an expandable file manager inside a saved record. Send `POST /api/web/records/{object}/{id}/attachment-tree` with a JSON object and normal session and CSRF headers. Keep the root record in the URL as the user expands branches in place. Fetch one page of one folder per request. The response never embeds child pages or a provider directory listing. This operation is browser-only.

### Root and field folders

Send `{}` for the first page. An order with an image, receipts, a readable discussion and a link to contacts could return the following page.

```json
{
  "items": [
    {"kind": "image", "field": "picture", "label": "Изображение"},
    {"kind": "attachments", "field": "receipts", "label": "Чеки"},
    {"kind": "comments", "field": "$comment"},
    {"kind": "relation", "field": "contacts", "label": "Контакты"}
  ],
  "maxDepth": 4
}
```

Preserve server order. Image fields come first, then ordinary file fields, rich text fields, the discussion folder and business relations. Within a group the server orders folders by field key. A visible field can have an empty folder. By default the initial request reads metadata and access decisions without looking up folder contents. Personal profile avatars have their own API.

When the URL root is a `Task`, the [repository](../../mp-backend/internal/postgres/attachment_tree.go) returns `maxDepth: 0`. The top level includes only that task's own readable file fields and discussion. The [count](../../mp-backend/internal/postgres/attachment_total.go) uses the same boundary. A parent, subtask, dependency or other linked record cannot contribute files through a task relation. A nonempty `path` returns 400. To see the files of a subtask, request that task as the root.

The [file tree](../../mp-frontend/src/workspace/Activity.tsx) resolves folder captions from the localized schema of the record at the end of the current path. It reads a related schema only when that record is expanded. If the field has no caption, use the tree label, the localized catalog name of a single relation target when available, then the field key. Only the tree response determines which folders exist. Navigation continues to use the original keys.

Send `{"field":"receipts"}` to open the order's receipts. The server lists saved originals in field order. An image folder has at most one original. A rich text folder has kind `attachments` and lists each uploaded original once, in order of first occurrence in the document. External links contribute no files. Prepared image sizes are available through the [image contract](GO_IMAGES.md#record-images-in-collections).

### Discussion files

For a readable discussion, show the localized Comments folder for `{"kind":"comments","field":"$comment"}`, even when empty. Use `{"field":"$comment"}` to open it. Include the same `path` as for the record's ordinary file fields. The reserved key is never a relation hop. At each record the server checks the [current discussion grant](GO_COLLABORATION.md#discussion-access-and-attachments) in addition to the file and row grants. A hidden discussion contributes no folder or files. Opening that folder directly returns 404.

Each item is an original file attached to a posted comment or reply. Messages are ordered by descending creation time and UUID. Files in one message retain their posted order. A draft or staged upload contributes nothing. This folder does not include message bodies or author identities. Downloads use the existing attachment route and recheck access.

### File count

Send `{"includeTotal":true}` on the root folder list to request `total`, including zero. The server counts distinct visible original file IDs across all reachable records up to the depth limit. The count includes readable discussion attachments and excludes prepared image sizes. It is independent of the page's limit and offset. A shared record can be visible under several paths but contributes its files once. Each response uses one transaction for the requested page and count.

This aggregate costs more than reading one folder. The repository groups records by object and access at each depth. It visits each readable record at its shortest distance, so an earlier visit always has at least as much remaining depth. Omit the flag or send false to skip this work and omit `total`. A true flag together with a nonempty path or a field returns 400. Fetch later pages without the flag.

### Related records

Send `{"field":"contacts","limit":1}` to expand the relation. Both single and multiple relations return record nodes. The example uses one of two contacts with the same display name.

```json
{
  "items": [
    {"kind":"record","object":"Contact","id":"652b0387-ac69-4985-93f1-5b615c40423d","name":"Иван Петров"}
  ],
  "maxDepth": 4,
  "nextOffset": 1
}
```

Records are ordered by object key and UUID. The name can be absent if the label is unavailable. Use the record identity from the response. A record can occur under different branches. Keep expansion state by root, complete path and field.

Append a hop containing the relation field and the selected record's object and ID. Omit the top-level `field` to list that contact's folders. For example, the following request can reveal a `documents` folder.

```json
{
  "path": [
    {"field":"contacts","object":"Contact","id":"652b0387-ac69-4985-93f1-5b615c40423d"}
  ]
}
```

To open the contact's documents, add the field to the same request.

```json
{
  "path": [
    {"field":"contacts","object":"Contact","id":"652b0387-ac69-4985-93f1-5b615c40423d"}
  ],
  "field":"documents"
}
```

A file item supplies the original file name, the size in bytes and the attachment ID for `GET /api/web/attachments/{id}`. The provider path remains private and may change while this view is open.

```json
{
  "items": [
    {"kind":"file","id":"8e69ba85-2d12-4f48-ac32-f5891b2b4231","name":"Договор.pdf","size":52763}
  ],
  "maxDepth":4
}
```

### Limits and access

- `limit` defaults to 50 and accepts 1 through 200. `offset` defaults to zero and accepts 0 through 2147483647. When `nextOffset` is present, pass it as `offset` for the same path and field. Its absence ends that folder. Each page uses a fresh database snapshot. Refresh a changed branch from the beginning.
- The root is at depth zero. Only hops to other records count. Follow the returned `maxDepth`. For roots other than tasks, four hops allow customer → order → invoice → payment → receipt. The last record still shows its file fields and any readable discussion folder. Its relation folders are omitted. Records already on the path cannot reappear as children.
- A file read grant and read access to the root are required. The server rechecks each edge, the relation identity attributes, the linked row and the requested field in one transaction. Each related object type contributes its row predicate to the membership query before pagination. Closed records yield no item or count. The [label and avatar permission](RECORDS.md#relation-labels-and-navigation) alone never opens an attachment branch. Download checks current access again.
- An empty page returns `"items":[]`. Unknown properties, invalid IDs, query parameters, out-of-range pagination and excessive depth return 400. Treat 403 or 404 as a reason to clear that branch and any cached previews. A removed edge, inaccessible field or attempt to revisit an ancestor can invalidate an earlier path.

## Read, discard and recover

- `GET /attachments/{id}/info` returns metadata with the same receipt shape. A bound file has no expiry. `GET /attachments/{id}` returns verified bytes with an attachment disposition and `private, no-store`. For browser previews fetch the blob and revoke its object URL when the component unmounts or loses access.
- `DELETE /attachments/{id}` discards an unbound upload belonging to the caller and returns 204. Discarding an unbound original also expires its staged variants. Remove bound files through their owning resource.
- The uploader and credential must match until binding. Unbound uploads expire after 24 hours by default. A draft follows its current Redis deadline, which reading a file cannot extend. Discarding the draft invalidates its receipts. The [cleanup job](GO_STORAGE.md#record-upload-cleanup) rechecks expiry before removing stored bytes.
- If the SQL deadline has passed for a draft attachment, [copy repair](GO_STORAGE.md#replication-and-recovery) also checks the current draft expiry in Redis. A live draft keeps its file eligible for repair. The worker rechecks its lease and the upload state before writing. A missing draft leaves the file for cleanup. If Redis is unavailable, the repair stays queued for retry.
- Upload and binding require file create/read grants for `files/files` plus access to the target. For a record this includes `attach`, readable and writable field access and permission to create or update the record. An integration needs `storage:files:write`, `storage:files:read`, `records:read` and `records:write` for that workflow. Passing the upload check never guarantees a later save. Downloads check file read access and the current visible field, discussion or profile. A missing or inaccessible receipt may return 404. Treat 403 and 404 as a reason to clear local previews.
