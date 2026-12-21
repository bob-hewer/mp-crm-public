# File storage in the Go backend

## Ownership

The [storage core](../../mp-backend/internal/core/storage) owns the file and connection models, selection of primary and replica destinations, verification, repair and status. Its [PostgreSQL repository](../../mp-backend/internal/core/storage/postgres) persists assignments, encrypted credentials, locations and incidents. Its pending copies reference durable runs in the [jobs repository](GO_JOBS.md). The core also owns its [HTTP operations](../../mp-backend/internal/core/storage/httpapi) and [operator commands](../../mp-backend/internal/core/storage/command). The shared HTTP routers authenticate requests and mount those operations. [Application services](../../mp-backend/internal/app/services.go) own the storage commands, database connections, repair handler and incident warning monitor. Maintenance entry stops the workers and closes the data connections before confirming the pause.

Only the [concrete storage adapters](../../mp-backend/internal/adapters/storage) live outside the storage core. Each implements the configuration and transfer contracts for one provider. The core registry resolves the adapter from the saved connection type. To support another provider, implement the core `Adapter` interface and register that implementation at application startup. Provider code never chooses a replica, authorizes an API user or schedules a repair.

## Purposes and connections

The daemon manages three namespaces. `files` contains user files, `backups` contains backup artifacts, and `logs` contains log artifacts. The service stores bytes supplied by a caller. Creating a database dump, rotating the daemon's diagnostic log, and deciding how long to retain artifacts belong to their producers.

A connection names one private storage root. Each purpose selects one primary connection and optionally one different replica. Any configured connection can serve any number of purposes. For example, with a connection rooted at `crm`, the provider receives keys under `crm/files/`, `crm/backups/` and `crm/logs/`. Raw uploads, backups, logs and earlier files keep their UUID keys. New record uploads use the [record file layout](#record-file-layout). The caller cannot select a provider path. A fresh installation uses the built-in connection `local` for all three purposes.

The shared connection catalog supports local disk, S3-compatible storage, WebDAV, Google Drive and Yandex Disk. See [adapter configuration](STORAGE_ADAPTERS.md) for all accepted settings, authentication requirements and restrictions. For independent failure protection, choose destinations on different infrastructure. Distinct directories on the same disk share its failure modes.

## Record file layout

The [record API](GO_ATTACHMENTS.md) uses stable file IDs throughout staging, binding and renaming. A new upload is first written to `files/_staged/<file UUID>`. This works even when no record ID has been assigned. After binding, the [placement worker](../../mp-backend/internal/postgres/upload_placement.go) derives the destination from the owning record. A provider with a connection root named `crm` can show the following paths. Each placeholder stands for the full UUID.

```text
crm/files/Заказы/Заказ № 42/
  .mpcrm.json
  Изображение/
    Фото - <original UUID>.jpg
    128 - <small UUID>.png
    512 - <preview UUID>.png
  Вложения/
    Чеки/
      Чек - <file UUID>.pdf
    Комментарии/
      Уточнение - <file UUID>.txt
```

The object and attachment field use their base `settings.label`, falling back to the corresponding technical key. Provider paths are shared across users. A record directory uses the value of its configured title field, or `Без названия`. The original, small and preview image files share `Изображение` for both image modes. The size labels identify rendition limits. A small source can produce a smaller result. Personal avatars use the same layout under their user record.

The [directory marker](../../mp-backend/internal/core/storage/record_marker.go) is a private file named `.mpcrm.json` in the record directory. It contains only the full record ID, for example `{"recordId":"a3f91c2b-bd10-48b0-b594-d4a96ec78310"}`. It has no upload receipt and never appears in the attachment tree. Preserve hidden files in the independent provider snapshot. File names still include their own full file ID before an ordinary extension. Fields with identical sanitized labels can share a physical directory. The database retains their separate bindings.

### Duplicate record titles

The first record to reserve a name gets the plain title. If `Заказ № 42` is taken, the example record gets `Заказ № 42 - A3F91C2B`. Only a collision adds a suffix. The [reservation](../../mp-backend/internal/postgres/placement_folders.go) starts with the first eight uppercase hexadecimal digits of the UUID. If the result is also taken, it tries two more digits at a time. Case and Unicode equivalents share a reservation. The selected spelling persists while files use it, even when another record frees the plain name.

All fields and variants of the record use that reservation. Before writing any file, the worker verifies ownership at both assigned destinations. A foreign marker or a nonempty directory with no valid marker prevents a new claim there. A conflict at an additional destination can require a new common directory for existing files, each on its original connections. If a previously used directory no longer has the right marker, restore ownership before retrying. Do not edit markers in parallel with CRM.

The [path builder](../../mp-backend/internal/core/storage/record_path.go) replaces separators, control characters and unsafe punctuation, protects reserved device names, and shortens long names on UTF-8 boundaries. The record key has a 511-byte budget excluding the connection root. The CRM keeps the original title and file name. Anyone with direct provider access can see names and content, so limit access to the entire root to trusted operators. Only the [browser attachment tree](GO_ATTACHMENTS.md#expand-the-attachment-tree) follows relations. Each file stays with its owning record regardless of how many paths lead to it.

### Placement and renames

1. Binding, including a change of owner during a record merge, schedules placement in the record transaction. A change to the title schedules that record's files. Publication compares object labels, title field keys and attachment field labels, scheduling only affected objects. The upgrade leaves earlier flat keys and directories with full UUID suffixes in place.
2. The worker reserves a second key and a time-limited claim in PostgreSQL. It records when marker checks have succeeded and copying may begin. A restart can then distinguish an unconfirmed directory from a partially copied file. It verifies the size and SHA-256 at the reserved key on each assigned destination and fills missing or damaged copies from verified bytes. A single destination works by itself. With a replica, both new copies must verify before the address changes. Until then downloads continue to use the previous address.
3. The worker switches the file address, updates the cleanup receipt, clears superseded repair work and checkpoints the job in one transaction. Reads that started with a stale address can retry at the new one. The next step verifies the new copies again before retiring the previous ones. A final check catches concurrent renames and rebindings. A failed transfer keeps both addresses available for retry or cleanup. Provider transfers hold no database transaction.
4. The worker treats spelling changes that differ only by case or Unicode normalization as the same address to avoid deleting an alias on case-insensitive storage. After the last current or reserved file leaves a directory, the worker releases its marker on the recorded destinations. Remote providers may retain empty folders. Coordinate database recovery with independent copies of the provider roots. UUIDs in file names alone cannot reconstruct record relations or access policies.

### Recover a manually renamed record directory

If a download fails, [repair](#replication-and-recovery) checks the stored address and any replica first. If neither supplies a verified copy, the worker can locate a sibling record folder by reading its `.mpcrm.json` marker. For older directories it still recognizes the trailing ` - <record UUID>`. This also works during a pending placement. The expected folder may already exist after recovery of another file. Only a single alternative is accepted. A duplicate match produces an ambiguous folder log entry and leaves recovery pending.

The [lookup](../../mp-backend/internal/core/storage/record_recovery.go) examines only immediate children of the expected object directory. It stops after 30 seconds or 10,000 entries. The category, field directory and file name must still match. The worker verifies size and SHA-256 before copying bytes back and leaves the manually renamed folder intact. Retry the download after repair. No second storage account is required.

Listing the CRM tree or opening a record never scans cloud storage. For a folder moved outside the object, a missing marker or legacy suffix, a changed file name, or a listing over the limit, restore the expected path manually. If every copy is lost, restore from backup.

## Integration API

The [OpenAPI document](../../mp-backend/internal/api/v1/openapi.json) defines the machine-readable contract. A request requires exactly one Bearer API key. Browser cookies grant no access. Each operation requires both the key's matching scope and its API user's effective storage ACL for that purpose. A grant for `files` cannot be used for `backups` or `logs`. When the ACL evaluator is unavailable the request fails closed. Possession of a file ID grants no rights.

The metadata compiler loads the [factory policies](../../mp-backend/resources/metadata/acl/files) and any instance overrides under the same relative paths. Before accepting an upload or download, the public HTTP operation checks the [published policy for the requested purpose](ACL.md#file-and-administration-permissions) against the current role memberships, including roles inherited from groups. Upload uses the metadata action `create`. Download uses `read`. The role editor exposes Download and Upload separately for each purpose. Granting either operation for backup files leaves the creation and restoration of CRM backups restricted to administrators. The catalog can declare `delete`, but there is no public file deletion endpoint. The factory General role grants uploads and downloads in `files` only. A correctly scoped key without the necessary role grant receives 403. A stale or unavailable catalog prevents transfer.

| Method and path | Request | Successful response |
| --- | --- | --- |
| `POST /api/v1/storage/{purpose}` | Raw bytes, including an empty file. Set `Content-Type: application/octet-stream`. Default maximum 200 MiB (209715200 bytes). Requires `storage:{purpose}:write`. | `201` JSON with `id`, `purpose`, byte `size` and lowercase hex `sha256`. `Location` contains the download path. |
| `GET /api/v1/storage/{purpose}/{id}` | A nonzero lowercase canonical UUID. Requires `storage:{purpose}:read`. | `200 application/octet-stream` with `Content-Length` and an attachment disposition. The service verifies the length and SHA-256 before sending bytes. |

Set [`MAX_UPLOAD_SIZE_MIB`](../../mp-backend/README.md#environment-variables) in **System → Environment variables**. A checked restart applies the replacement. Reset restores the process value, native file value or default of 200 MiB. The server accepts 1–8589934591 whole MiB. The upper bound keeps byte counts exact in JSON clients. The server rejects empty or invalid settings at startup. The limit applies to each new file, regardless of purpose. [Image fields](GO_IMAGES.md) also enforce their own size and decoding limits. An authorized request that exceeds it gets HTTP 413, whether the server detects this from `Content-Length` or while staging a stream of unknown length. No file ID is created. Reducing the limit preserves downloads and repairs of larger files already accepted. Each transfer uses its own recorded size as the byte ceiling and the service checks the checksum before delivery. [NDJSON import](GO_JOBS_API.md) has its own limit.

For both paths, replace `{purpose}` with `files`, `backups` or `logs`. Send an archive as raw bytes. Multipart uploads and client-provided filenames are outside this contract. Each POST generates a new UUID, including a retry after a lost response. Keep the returned file ID in the calling application.

```sh
curl --fail-with-body --request POST \
  --header "Authorization: Bearer $MPCRM_API_KEY" \
  --header 'Content-Type: application/octet-stream' \
  --data-binary @report.pdf "$CRM_URL/api/v1/storage/files"

curl --fail --header "Authorization: Bearer $MPCRM_API_KEY" \
  --output report.copy.pdf "$CRM_URL/api/v1/storage/files/$FILE_ID"
```

A successful upload can return the following body.

```json
{"id":"d6288093-cb24-4c36-ab62-2da72ef7fc13","purpose":"files","size":3,"sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"}
```

| Error | Meaning |
| --- | --- |
| `401` | Missing, invalid or revoked Bearer credential. |
| `403` | Missing key scope or denied storage ACL. |
| `404` | Unknown path or purpose, malformed ID, missing file, or file belonging to another purpose. |
| `405` | Unsupported method on a known route. See `Allow`. |
| `413`, `415` | The upload exceeds the size limit, or the media type is unsupported. |
| `503` | Authentication, authorization or durable metadata is unavailable, or no usable copy can be written or read. |

Errors have the existing v1 JSON envelope, for example `{"error":{"code":"FORBIDDEN","message":"File access is forbidden."}}`. Provider errors, credentials and filesystem paths are withheld. There are no connection-management operations in v1.

## Connection catalog

The [Storage page](../../mp-frontend/src/workspace/Storage.tsx) uses two routes and the same [web API](#administrator-web-api). It separates connection lists by adapter type.

- **System → Storage** (`/crm/storage`) lists the built-in disk and all other `local` connections. Use **Add local folder** here to register a directory on the installation disk. The [assignment pickers](#assigning-destinations) use the complete catalog across both routes.
- **Integrations → Storage** (`/crm/storage-connections`) lists external connections only. It offers setup for S3, WebDAV, Google Drive and Yandex Disk.

Both routes use `admin/storage` independently of API key permissions. Reading the directory and current assignments requires `read`. Creating a connection, replacing credentials and removing an unused connection require `update`. The directory lists saved connections even when their provider has no setup tile. Opening it never contacts the provider or requests sign-in.

Each row shows primary and replica assignments by purpose. Matching names also show the connection IDs. **Check** runs a [read-only adapter probe](STORAGE_ADAPTERS.md#deployment-and-failure-behaviour) on the selected ID, including an unused connection or the built-in disk. The result describes only the directory listing or metadata read performed by that adapter. A successful check says nothing about writes, free space or individual files. A negative result can indicate a service outage, an inaccessible directory or expired credentials. A denied request leaves reachability unknown. Checks run independently and the browser discards results on leaving the catalog.

Use **Replace credentials** with the original destination and new credentials. The server checks the adapter’s destination and account rules before replacing the encrypted configuration. A mismatch leaves the previous configuration in place. Successful replacement preserves the ID, file references and assignments. The browser clears that row’s previous result, including a check in progress. Check again to confirm access.

Select a [provider tile](../../mp-frontend/src/workspace/ProviderCatalog.tsx) to open a new connection form. Selecting it again starts a separate connection. When the installation has [Google OAuth credentials](STORAGE_ADAPTERS.md#google-sign-in), **Sign in with Google** displays the full-access warning. Cancel to keep the editor open without starting authorization. Continuing opens Google consent and returns to the folder selector. Credential replacement shows the same warning and keeps the original account and destination. For a shared drive, the Google Drive form also reads a [service account JSON file](STORAGE_ADAPTERS.md#google-drive) up to 16 KiB into the dialog. Select a [shared drive or folder](#browse-and-create-cloud-folders) by ID. Replacing the file clears that choice. Draft credentials stay out of the query cache and browser storage.

The Yandex Disk tile appears when the installation has [Yandex OAuth credentials](STORAGE_ADAPTERS.md#yandex-disk). Sign in with the owner of the Disk and select a directory. Without a configured client, the directory still lists existing connections and allows read checks. Connections that require the client for another sign-in explain how to restore it. Earlier manual connections retain their token replacement form.

Saving refreshes the directory without writing assignments. Failed submissions keep the form open for correction. The list hides removal for the built-in disk and disables it for assigned destinations. Other rows require confirmation. The server also protects earlier files and pending repairs, even after reassignment.

## Assigning destinations

In **System → Storage**, users with `admin/storage:update` choose a primary and an optional replica independently for files, backup archives and logs. Each picker lists the built-in disk and existing connections. The replica excludes the primary. Selecting the current replica as primary clears the replica choice. Matching names include IDs. **Cancel** resets just that purpose. **Save** sends one [assignment update](#administrator-web-api). A failed update leaves the choice available for correction.

**New connection** opens the [external storage catalog](#connection-catalog) for the selected purpose. Saving or canceling the new connection returns focus to that purpose. Use **Storage assignments** to go back without opening a provider. The **Storage connections** shortcut also keeps the pending choices and uses the most recently edited purpose for the return. A newly added destination becomes available for selection. Only a separate **Save** in System changes the assignment.

For this round trip, the [workspace store](NAVIGATION.md#returning-to-a-section) remembers only the purpose and the previous and selected connection IDs, scoped to the current account and tab. The selection survives a full page load when session storage is available. The browser clears it from storage when the assignments load again or the update grant is lost. A changed server assignment takes precedence. If a selected destination has disappeared, choose another destination or cancel before saving.

Changing an assignment affects future writes. Existing files and repairs keep the destinations recorded at upload. See [replication and recovery](#replication-and-recovery).

## Administrator web API

All operations require a human browser session. Administrators have access, and other users need the appropriate `admin/storage` grant for reading or changing settings. Mutations also require the trusted browser origin and the current session's `X-CSRF-Token`. Send `Content-Type: application/json` when a body is required. See the [web session contract](../ARCHITECTURE.md#browser-and-integration-api-contracts). Bearer credentials cannot call these routes.

| Method and path | Request and result |
| --- | --- |
| `GET /api/web/admin/storage/connections` | Returns `200` with a JSON array of `{id,name,type}` objects shared by every purpose, including `local`. Connections using browser sign-in also have `oauth: true`. Configurations and credentials are write-only. |
| `POST /api/web/admin/storage/connections` | JSON with `name`, `type`, optional relative `root` and adapter-specific `options`. Returns `201` with the public connection object. Creation does not change any assignment. |
| `PUT /api/web/admin/storage/connections/{id}/credentials` | Send the complete adapter configuration (`type`, `root`, `options`) with replacement credentials for the same destination. Returns `204`. To switch destination, create a new connection. |
| `DELETE /api/web/admin/storage/connections/{id}` | Removes an unused connection and its saved credentials. Returns `204`. A current assignment, stored file or repair referencing a connection prevents removal. The built-in connection is permanent. |
| `GET /api/web/admin/storage/connections/{id}/status` | Requires `read`. Accepts a connection UUID or `local`. Returns `200` with `{id,reachable}` after one read-only probe outside the authorization transaction. A failed probe returns `reachable: false` without provider details. A missing connection returns `404`. |
| `GET /api/web/admin/storage/status` | With read access, probe assigned destinations and return one entry per purpose. Each primary and optional replica reports `id`, `type`, `health`, `reachable` and `pendingCopies`. The authorization transaction ends before contacting providers. A shared connection is probed once per request. |
| `GET /api/web/admin/storage/assignments` | Returns `200` with one `{purpose,primaryId,replicaId}` object per purpose. A missing replica appears as JSON `null`. |
| `PUT /api/web/admin/storage/assignments/{purpose}` | Replaces that purpose's selection. Supply `primaryId` and a different `replicaId`, or `null` for primary-only storage. Returns `204`. Other purposes keep their selections. |

For example, create a local connection with `{"name":"Archive volume","type":"local","root":"archive"}`. Use the returned ID in the assignment. To send backups to this connection and retain a copy on the built-in server disk, PUT `{"primaryId":"<returned-id>","replicaId":"local"}` to `/api/web/admin/storage/assignments/backups`. The same ID can subsequently be selected for logs and files.

The web API returns `{"error":"<code>"}` on failure. Expect `400` for invalid configuration or assignment, `401` for failed authentication, `403` for a failed origin, CSRF or admin check, `404` for a missing connection, `409` for a duplicate or protected destination, `413` for a body above the request limit, `415` for a non-JSON body and `503` for an unavailable service. Connection configuration bodies are limited to 64 KiB and assignment bodies to 16 KiB. Send both assignment members, including an explicit `"replicaId":null` to remove the mirror. Rotation of the built-in `local` connection has no route.

### Storage provider sign-in

The [flow manager](../../mp-backend/internal/core/storage/oauth.go) keeps each setup on the server. The [browser](../../mp-frontend/src/workspace/storage-oauth.ts) sends only references, labels and folder IDs. Routes below are relative to `/api/web/admin/storage/`. All POSTs require `admin/storage:update`, the current session's CSRF token and a trusted origin. The callback only hands off a one-time reference. Provider network operations run outside settings transactions. Saving rechecks the update grant in the write transaction.

| Operation | Contract |
| --- | --- |
| `GET oauth` | Requires read access. Returns the list of configured provider types, for example `["google_drive","yandex_disk"]`. |
| `POST oauth/start` | Send `type`, an optional draft `name` and, for replacement only, `connectionId`. Open the returned `url` in the current tab. The server builds the callback from its trusted origin. |
| `GET oauth/google_drive/callback` or `GET oauth/yandex_disk/callback` | The provider returns `state` and a `code` or `error`. The top-level GET includes the installation's SameSite=Lax cookie. CRM consumes the session-bound state and returns HTTP 303 to `/crm/storage-connections#oauth=…` with referrer forwarding disabled. No provider response is echoed. |
| `POST oauth/resume` | Send the fragment's `returnId` once. The browser clears the fragment before this request. CRM exchanges the code server-side and returns `type`, `name`, optional `connectionId` and `result` (`ready`, `cancelled` or `failed`). Only `ready` includes a `draftId`. No connection has been written. |
| `POST oauth/save` | For a new connection, send `draftId`, `name` and the selected `folder` ID. The Yandex Disk root uses an explicit empty string. For replacement send only `draftId`. CRM verifies the original account and folder. Returns 204 on success. A different account or duplicate destination returns 409. |
| `POST oauth/cancel` | Send `draftId` to discard the setup. Returns 204. |

State and the final draft each expire after ten minutes. The return reference lasts one minute. Each is bound to the initiating browser session. Saving consumes the draft even if the provider rejects the destination. A repeated callback, expired setup or daemon restart requires signing in again. Never log callback query strings at a reverse proxy. CRM stores neither authorization codes nor provider errors in the catalog, history or browser storage.

The [storage migration](../OPERATIONS.md#updating-and-rolling-back) adds `mpcrm_filestore.connections.oauth`, defaulting to false on existing connections. Creation and replacement write this flag alongside the encrypted configuration so listing never has to load secrets. Assignments and destination identifiers remain unchanged. Removing installation credentials leaves the connections and encrypted configurations intact. Google Drive requires its configured client for access. Yandex Disk only needs its client for sign-in. Restore the client before reconnecting.

### Browse and create cloud folders

These internal setup operations require a human session with `admin/storage:update`, a trusted origin, CSRF token and JSON body (up to 64 KiB). Both use POST so credentials stay out of URLs. For a new OAuth connection send `draftId` instead of both `type` and `options` on each request. For manual setup supply the proposed connection's credentials. Folder browsing does not save credentials, register a connection or change an assignment. Creating a folder writes to the provider immediately, even if the administrator later abandons setup.

| Endpoint | JSON body | Success |
| --- | --- | --- |
| `POST /api/web/admin/storage/folders/list` | Require `draftId` or both `type` and `options`. Optional strings `parent` and `cursor`. | `200` with `{"folders":[{"id":"…","name":"…"}]}` and optional `nextCursor`. A Google folder with `readOnly: true` permits navigation only. |
| `POST /api/web/admin/storage/folders/create` | Require `name` plus `draftId` or both `type` and `options`. Optional string `parent`. | `201` with the newly created folder's `id` and `name`. |

Start with no parent. Use a returned ID as the next request's `parent`. Keep the ancestor IDs in the client to navigate back. For the next page, send `nextCursor` unchanged as `cursor` with the same parent and credentials. Stop only when the cursor is absent. A page may contain no selectable folders and still have another page. The provider page size is 50. The listing contains no files. The creation name is a single component of at most 255 UTF-8 bytes. Empty or whitespace-only names, control characters, path separators, `.` and `..` are rejected.

| Provider | Setup credentials in `options` | Starting point and selection |
| --- | --- | --- |
| `google_drive` | `service_account_credentials` as a JSON string containing the service account document. Omit `root_folder_id` while browsing. | The first page lists accessible shared drives. Enter a drive before creating a folder. Save the selected drive or folder ID as `options.root_folder_id` when creating the connection. Google permits duplicate folder names, so keep the ID. |
| `yandex_disk` | `access_token`, optionally the matching `user_id`. | An empty parent is the Disk root. Returned IDs are relative paths, suitable for the connection's top-level `root`. The [connection path rules](STORAGE_ADAPTERS.md#connection-input) apply to selectable folders and new names. |

For [Google sign-in](STORAGE_ADAPTERS.md#google-sign-in), start with `{"draftId":"<reference>"}`. Omitting `parent` lists My Drive or creates a folder there. CRM resolves the [root alias](https://developers.google.com/workspace/drive/api/guides/folder) to its actual folder ID before checking capabilities and matching children. Two additional `parent` values work only for listing with a Google OAuth draft.

| Selector | Collection |
| --- | --- |
| `@shared-with-me` | **Shared with me** lists directly shared folders using [`sharedWithMe = true`](https://developers.google.com/workspace/drive/api/guides/ref-search-terms). A shared folder can appear even if the account cannot see its parent. |
| `@shared-drives` | **Shared drives** lists the account’s [shared drives](https://developers.google.com/workspace/drive/api/reference/rest/v3/drives/list). Each returned ID opens the corresponding drive root. |

Both collections return `readOnly: true`. A collection cannot receive a child or become a destination. Enter a folder or drive by ID to list its immediate children, [including shared-drive items](https://developers.google.com/workspace/drive/api/guides/enable-shareddrives). CRM checks the actual parent and drive IDs and excludes trashed folders and shortcuts. A read-only folder may contain writable descendants. Creating a child or saving a destination requires a fresh check of the account’s ability to list and add children in the exact folder.

For a Google service account, send `{"type":"google_drive","options":{"service_account_credentials":"<service account JSON string>"}}`. If the result includes `{"id":"drive123","name":"Operations"}`, send the same credentials with `"parent":"drive123"` to browse its folders. Keep the parent when creating a child. Creating a shared drive itself is outside this endpoint. If the account can access a specific shared-drive folder by ID, that ID can also be supplied directly as the starting parent.

For example, list the Yandex root with `{"type":"yandex_disk","options":{"access_token":"<token>"}}`. If it returns a folder with ID `Office`, create a child with `{"type":"yandex_disk","options":{"access_token":"<token>"},"parent":"Office","name":"CRM"}`. Use the returned `Office/CRM` as `root` in a separate `POST /api/web/admin/storage/connections` request. The [adapter guide](STORAGE_ADAPTERS.md) explains how to obtain each provider's credentials.

Malformed request bodies or query parameters return `400 invalid_folder`. An unsupported provider or invalid selector returns `400 invalid_storage`. A missing settings grant returns `403 storage_forbidden`, while rejected provider credentials or permissions return `403 provider_forbidden`. A missing parent can return `404 storage_not_found`, an existing Yandex destination `409 storage_conflict`, and a provider outage `503 provider_unavailable`. The usual session, CSRF, size and media-type errors also apply. After a timeout during creation, refresh the parent before retrying. The provider may already have created the folder. These operations have no public integration API or CLI counterpart.

### Verify a new connection

1. Create the connection with the [provider settings](STORAGE_ADAPTERS.md) and retain the returned connection ID. Creating a connection checks its configuration. The Yandex adapter also verifies which Disk owns the token.
2. On a test installation, select that connection as the sole primary for a test purpose. Run the connection check in the Storage settings or use `mpcrm storage status <purpose>` to check the selected ID, type and connectivity. A successful transfer with a replica configured can mask a failed primary.
3. Using a key and role with both transfer permissions for that purpose, upload a small file, download the receipt's `Location` and compare the bytes. This exercises the actual provider's write and read permissions. The status command alone only probes reachability. Retain the file ID if the artifact will be needed again.
4. Configure the intended primary and optional replica. If one destination becomes unavailable, inspect the purpose status and `mpcrm jobs status storage`. An hour-old incident identifies the affected purpose and connection in the daemon log. After restoring access, check that `pendingCopies` returns to zero.

## Replication and recovery

1. The daemon stages the upload privately, enforcing the limit while counting bytes and computing SHA-256. It starts both configured writes concurrently, with up to five minutes per destination. A failed sole write, or two failed writes, produces no successful receipt.
2. After at least one successful write, PostgreSQL records the file, the selected connection IDs and any missing copy in one transaction. Success requires this commit. Changing an assignment affects subsequent uploads. Existing files retain their original locations, including jobs still waiting for repair.
3. The daemon logs the first failure for a purpose and connection. The [shared job dispatcher](GO_JOBS.md) claims repairs in the storage group. Each missing copy and its job are registered in the same transaction. After successful repair the file metadata and completed job also commit together. It verifies the destination before retrying and copies from a verified peer when available. Jobs survive restarts. Retries back off to five minutes and continue after an hour.
4. An unresolved incident reaching one hour produces an administrator-intervention log entry. A separate monitor checks overdue incidents even while repairs are busy. It logs the warning and then acknowledges it in PostgreSQL. If it stops between those actions, the warning can repeat on recovery. The worker keeps trying. There is no task-tracker integration.
5. On download, an unreadable or corrupt copy can be repaired from the other copy. Each adapter computes SHA-256 while writing the private staging file. The service checks its size and digest before serving it. If neither copy is usable, it returns an error. Failed local download staging and canceled transfers leave copy readiness intact.

For raw purpose uploads, an interrupted transfer can leave an unreferenced provider object. It cannot be downloaded by ID through the API. Before removing unreferenced data offline, account for in-flight uploads and all retained database snapshots. Removing a connection through the admin API never erases provider objects.

See [record attachments](GO_ATTACHMENTS.md) for staging, binding, reading and removing record files.

### Record upload cleanup

For record attachments, comments and image variants the [upload service](../../mp-backend/internal/core/storage/service.go) stages the body, computes its size and checksum, then registers the owner, target and both intended destinations **before any provider write**. The registration pins the connection IDs until a file receipt takes over or cleanup succeeds. Reassigning a purpose cannot redirect cleanup. A failed transfer or a failed receipt transaction leaves enough information to remove copies even when neither readiness flag was committed.

The [complete v1 restore](GO_LEGACY_IMPORT.md) checks attachment targets against the incoming catalog and records in a rolled-back publication. Preview performs no provider writes. Apply with attachments repeats this validation before any transfer. The [restore adapter](../../mp-backend/internal/postgres/transfer_attachments.go) then uploads each original to the installation's current `files` assignment under a fresh staged key, without holding the publication lock or a database transaction during provider I/O. Each reservation remains unreadable until the final transaction rechecks the revision, authorization, empty destination and targets, then binds the new IDs in the source order. The importing administrator owns the temporary claims. Binding restores the original author and switches access to the record or discussion.

If staging or publication fails, the adapter marks only that attempt's unbound, unfinished reservations due for cleanup. A lost commit acknowledgement cannot invalidate a committed attachment. A process crash or database outage leaves the normal staging expiry in force. Physical deletion is asynchronous and the storage volume needs room for staged copies during an import or retry.

Staged files expire after 24 hours. Binding the file clears its deadline. Detaching a bound file makes it eligible for removal. The system [cleanup job](../../mp-backend/internal/postgres/upload_cleanup.go) runs every 15 minutes. It claims one due, unbound file per step. A claimed file cannot be attached or selected for a new repair. A repair or relocation that started first protects its file for 20 minutes, longer than the 16-minute maximum duration of the entire attempt.

Provider operations run without an open database transaction. Cleanup removes the active and any reserved alternate key on both original destinations, including any interrupted copy, and accepts an already missing object on retry. Only the worker with a live job lease and the current deletion token can finish the step. It removes the upload registration, unused comment reference, file metadata, repairs and any resolved incident in the transaction that advances the job. A failed or interrupted deletion leaves its registration for another attempt after the 20-minute claim expires.

## Operator commands

While the application is ready, run `mpcrm storage status` for all purposes or `mpcrm storage status backups` for one. The other accepted arguments are `files` and `logs`. Commands go through the private Unix control socket. To consume structured output, use `mpcrm --output ndjson storage status`. Read `data.purposes` from the successful terminal result frame. Each entry has a `primary` and a nullable `replica` with connection ID, adapter type, health, reachability and pending-copy count.

| Health | Interpretation |
| --- | --- |
| `healthy` | The connectivity probe succeeded and no repairs are pending for that purpose and destination. |
| `degraded` | The probe succeeded, but at least one copy is awaiting repair. |
| `unavailable` | The latest probe failed or a copy has been awaiting repair for at least an hour. |

Each distinct connection has a two-second probe budget per status invocation, even when several purposes share it. A successful status command reports the observed health, including unavailable destinations. A successful read-only probe does not guarantee a future write or sufficient quota. The CLI reports live assignments. Reassigning a purpose does not cancel repair work on earlier destinations.

## Installation and backup

Production Compose stores local files under `./data/storage`. Development uses `./mpcrm-data/storage`. Original alpha.3 and alpha.4 archives keep them in the `state` volume until [transfer](../../deploy/INSTALL.md#move-existing-docker-volumes-into-data). Native installations can set `STORAGE_DIR` to an absolute path, otherwise they use `$XDG_STATE_HOME/mpcrm/storage-data` (or `~/.local/state/mpcrm/storage-data`). The daemon needs private, writable staging space for uploads and verified downloads. Provision temporary disk space for concurrent transfers. Native installations using S3, WebDAV or Google Drive need `rclone` in the daemon's executable path and trusted TLS CA certificates.

On first installation, [`mpcrm migrate`](../../mp-backend/internal/app/installation.go) creates the private storage key, the `mpcrm_filestore` schema and the default assignments. At application startup, on resume and during `mpcrm migrate status`, the [repository](../../mp-backend/internal/core/storage/postgres/filestore.go) checks the schema and all three assignments in a read-only transaction. It uses the existing key to decrypt the built-in connection. A missing assignment or an incorrect key requires operator intervention.

When application services first start, the daemon binds the local volume to the installation. Keep its hidden `.mpcrm-volume` marker with the stored bytes. Changing the native path or remounting an empty volume cannot silently redirect existing local connections. Restore or move the complete original directory, including its marker. A missing or mismatched local volume leaves other providers available.

The [Go installation backup](../OPERATIONS.md#backup-and-recovery) includes the `mpcrm_filestore` and `mpcrm_jobs` PostgreSQL schemas and the private `$XDG_STATE_HOME/mpcrm/filestore/` installation directory with its credential encryption key and volume binding. All provider contents are excluded, including local storage, replicas, original files, thumbnails, temporary uploads and volume markers. Preserve the retained provider roots independently. Production keeps that key in `data/state` and development uses `install-state`. Keep the key separately protected. Restore the matching state, database and file contents together. The catalog and repair queue alone cannot reconstruct bytes. The replica is a parallel copy and does not replace independent point-in-time backups.

When upgrading from the private repair queue, stop the old daemon before running the new binary. The [repair migration](../../mp-backend/internal/core/storage/postgres/filestore_repairs.go) runs only during `mpcrm migrate`. It registers every pending copy with the shared dispatcher in one transaction, including work previously leased. File locations, incident age and warning state are preserved. Previously pending repairs become eligible for a new attempt.
