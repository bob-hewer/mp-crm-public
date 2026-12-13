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

## Images and avatars

For [avatars and covers in collections](GO_IMAGES.md#record-images-in-collections), use the returned variant ID. A thumbnail on a closed link needs [the source relation parameters](GO_IMAGES.md#avatars-on-closed-relations) on the byte download. Supply all three together. They apply only to `GET /attachments/{id}`.

For an image the receipt also contains `value`. Submit that entire object unchanged as the single field value. It contains `id` for the original and `image` with format, dimensions, crop and two PNG variants. Use `value.image.small.id` for a thumbnail and `value.image.preview.id` for a preview. Download each through the same authenticated route as the original. See [image geometry and limits](GO_IMAGES.md) before enabling the crop control.

Send `POST /attachments/{originalId}/crop` with `application/json`. Coordinates refer to the unrotated original in integer pixels.

```json
{"x": 20, "y": 30, "width": 320, "height": 240}
```

The 200 response contains a new receipt with the same original ID. Keep its exact `value` for this edit. The current record keeps its saved crop until the next successful PATCH. Canceling an edit can leave unused variants for automatic cleanup. Clear a record image with `null`.

`GET /profile/avatar` and `GET /profile/avatar/{userId}` return `{"value":null}` or the saved value in that property. To set your own avatar, send only the image value as the JSON body of `PUT /profile/avatar`. Use `DELETE /profile/avatar` to clear it. Both writes return 204.

## Read, discard and recover

- `GET /attachments/{id}/info` returns metadata with the same receipt shape. A bound file has no expiry. `GET /attachments/{id}` returns verified bytes with an attachment disposition and `private, no-store`. For browser previews fetch the blob and revoke its object URL when the component unmounts or loses access.
- `DELETE /attachments/{id}` discards an unbound upload belonging to the caller and returns 204. Discarding an unbound original also expires its staged variants. Remove bound files through their owning resource.
- The uploader and credential must match until binding. Unbound uploads expire after 24 hours by default. A draft follows its current Redis deadline, which reading a file cannot extend. Discarding the draft invalidates its receipts. The [cleanup job](GO_STORAGE.md#record-upload-cleanup) rechecks expiry before removing stored bytes.
- If the SQL deadline has passed for a draft attachment, [copy repair](GO_STORAGE.md#replication-and-recovery) also checks the current draft expiry in Redis. A live draft keeps its file eligible for repair. The worker rechecks its lease and the upload state before writing. A missing draft leaves the file for cleanup. If Redis is unavailable, the repair stays queued for retry.
- Upload and binding require file create/read grants for `files/files` plus access to the target. For a record this includes `attach`, readable and writable field access and permission to create or update the record. An integration needs `storage:files:write`, `storage:files:read`, `records:read` and `records:write` for that workflow. Passing the upload check never guarantees a later save. Downloads check file read access and the current visible field, discussion or profile. A missing or inaccessible receipt may return 404. Treat 403 and 404 as a reason to clear local previews.
