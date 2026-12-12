# File storage in the Go backend

## Ownership

The [storage core](../../mp-backend/internal/core/storage) owns the file and connection models, selection of primary and replica destinations, verification, repair and status. Its [PostgreSQL repository](../../mp-backend/internal/core/storage/postgres) persists assignments, encrypted credentials, locations and incidents. Its pending copies reference durable runs in the [jobs repository](GO_JOBS.md). The core also owns its [HTTP operations](../../mp-backend/internal/core/storage/httpapi) and [operator commands](../../mp-backend/internal/core/storage/command). The shared HTTP routers authenticate requests and mount those operations. Application startup registers commands, supplies the database and registers the repair handler.

Only the [concrete storage adapters](../../mp-backend/internal/adapters/storage) live outside the storage core. Each implements the configuration and transfer contracts for one provider. The core registry resolves the adapter from the saved connection type. To support another provider, implement the core `Adapter` interface and register that implementation at application startup. Provider code never chooses a replica, authorizes an API user or schedules a repair.

## Purposes and connections

The daemon manages three namespaces. `files` contains user files, `backups` contains backup artifacts, and `logs` contains log artifacts. The service stores bytes supplied by a caller. Creating a database dump, rotating the daemon's diagnostic log, and deciding how long to retain artifacts belong to their producers.

A connection names one private storage root. Each purpose selects one primary connection and optionally one different replica. Any configured connection can serve any number of purposes. For example, with a connection rooted at `crm`, the provider receives keys under `crm/files/`, `crm/backups/` and `crm/logs/`. Within those directories the key is a server-generated UUID. The caller cannot select a provider path. A fresh installation uses the built-in connection `local` for all three purposes.

The shared connection catalog supports local disk, S3-compatible storage, WebDAV, Google Drive and Yandex Disk. See [adapter configuration](STORAGE_ADAPTERS.md) for all accepted settings, authentication requirements and restrictions. For independent failure protection, choose destinations on different infrastructure. Distinct directories on the same disk share its failure modes.

## Integration API

The [OpenAPI document](../../mp-backend/internal/api/v1/openapi.json) defines the machine-readable contract. A request requires exactly one Bearer API key. Browser cookies grant no access. Each operation requires both the key's matching scope and its API user's effective storage ACL for that purpose. A grant for `files` cannot be used for `backups` or `logs`. When the ACL evaluator is unavailable the request fails closed. Possession of a file ID grants no rights.

The metadata compiler loads the [factory policies](../../mp-backend/resources/metadata/acl/files) and any instance overrides under the same relative paths. Before accepting an upload or download, the public HTTP operation checks the [published policy for the requested purpose](ACL.md#file-and-administration-permissions) against the current role memberships, including roles inherited from groups. Upload uses the metadata action `create`. Download uses `read`. The catalog can declare `delete`, but there is no public file deletion endpoint. The factory General role grants uploads and downloads in `files` only. A correctly scoped key without the necessary role grant receives 403. A stale or unavailable catalog prevents transfer.

| Method and path | Request | Successful response |
| --- | --- | --- |
| `POST /api/v1/storage/{purpose}` | Raw bytes, including an empty file. Set `Content-Type: application/octet-stream`. Default maximum 200 MiB (209715200 bytes). Requires `storage:{purpose}:write`. | `201` JSON with `id`, `purpose`, byte `size` and lowercase hex `sha256`. `Location` contains the download path. |
| `GET /api/v1/storage/{purpose}/{id}` | A nonzero lowercase canonical UUID. Requires `storage:{purpose}:read`. | `200 application/octet-stream` with `Content-Length` and an attachment disposition. The service verifies the length and SHA-256 before sending bytes. |

Set the optional `MAX_UPLOAD_SIZE_MIB` to a positive whole number of MiB (1–8589934591) in the root `.env` and recreate the server container, or restart the native server with that environment variable. The upper bound keeps byte counts exact in JSON clients. The server rejects empty or invalid settings at startup. The limit applies to each new file, regardless of purpose. An authorized request that exceeds it gets HTTP 413, whether the server detects this from `Content-Length` or while staging a stream of unknown length. No file ID is created. Reducing the limit preserves downloads and repairs of larger files already accepted. Each transfer uses its own recorded size as the byte ceiling and the service checks the checksum before delivery. [NDJSON import](GO_JOBS_API.md) has its own limit.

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

## Administrator web API

All operations require a human browser session. Administrators have access, and other users need the appropriate `admin/storage` grant for reading or changing settings. Mutations also require the trusted browser origin and the current session's `X-CSRF-Token`. Send `Content-Type: application/json` when a body is required. See the [web session contract](../ARCHITECTURE.md#browser-and-integration-api-contracts). Bearer credentials cannot call these routes.

| Method and path | Request and result |
| --- | --- |
| `GET /api/web/admin/storage/connections` | Returns `200` with a JSON array of `{id,name,type}` objects shared by every purpose, including `local`. Configurations and credentials are write-only. |
| `POST /api/web/admin/storage/connections` | JSON with `name`, `type`, optional relative `root` and adapter-specific `options`. Returns `201` with the public connection object. Creation does not change any assignment. |
| `PUT /api/web/admin/storage/connections/{id}/credentials` | Send the complete adapter configuration (`type`, `root`, `options`) with replacement credentials for the same destination. Returns `204`. To switch destination, create a new connection. |
| `DELETE /api/web/admin/storage/connections/{id}` | Removes an unused connection and its saved credentials. Returns `204`. A current assignment, stored file or repair referencing a connection prevents removal. The built-in connection is permanent. |
| `GET /api/web/admin/storage/assignments` | Returns `200` with one `{purpose,primaryId,replicaId}` object per purpose. A missing replica appears as JSON `null`. |
| `PUT /api/web/admin/storage/assignments/{purpose}` | Replaces that purpose's selection. Supply `primaryId` and a different `replicaId`, or `null` for primary-only storage. Returns `204`. Other purposes keep their selections. |

For example, create a local connection with `{"name":"Archive volume","type":"local","root":"archive"}`. Use the returned ID in the assignment. To send backups to this connection and retain a copy on the built-in server disk, PUT `{"primaryId":"<returned-id>","replicaId":"local"}` to `/api/web/admin/storage/assignments/backups`. The same ID can subsequently be selected for logs and files.

The web API returns `{"error":"<code>"}` on failure. Expect `400` for invalid configuration or assignment, `401` for failed authentication, `403` for a failed origin, CSRF or admin check, `404` for a missing connection, `409` for a duplicate or protected destination, `413` for a body above the request limit, `415` for a non-JSON body and `503` for an unavailable service. Connection configuration bodies are limited to 64 KiB and assignment bodies to 16 KiB. Send both assignment members, including an explicit `"replicaId":null` to remove the mirror. Rotation of the built-in `local` connection has no route.

### Browse and create cloud folders

These internal setup operations require a human session with `admin/storage:update`, a trusted origin, CSRF token and JSON body (up to 64 KiB). Both use POST so credentials stay out of URLs. Supply the proposed connection's credentials on each request. Folder browsing does not save credentials, register a connection or change an assignment. Creating a folder writes to the provider immediately, even if the administrator later abandons setup.

| Endpoint | JSON body | Success |
| --- | --- | --- |
| `POST /api/web/admin/storage/folders/list` | Required `type`, `options`. Optional strings `parent` and `cursor`. | `200` with `{"folders":[{"id":"…","name":"…"}]}` and optional `nextCursor`. |
| `POST /api/web/admin/storage/folders/create` | Required `type`, `options` and `name`. Optional string `parent`. | `201` with the newly created folder's `id` and `name`. |

Start with no parent. Use a returned ID as the next request's `parent`. Keep the ancestor IDs in the client to navigate back. For the next page, send `nextCursor` unchanged as `cursor` with the same parent and credentials. Stop only when the cursor is absent. A page may contain no selectable folders and still have another page. The provider page size is 50. The listing contains no files. The creation name is a single component of at most 255 UTF-8 bytes. Empty or whitespace-only names, control characters, path separators, `.` and `..` are rejected.

| Provider | Setup credentials in `options` | Starting point and selection |
| --- | --- | --- |
| `google_drive` | `service_account_credentials` as a JSON string containing the service account document. Omit `root_folder_id` while browsing. | The first page lists accessible shared drives. Enter a drive before creating a folder. Save the selected drive or folder ID as `options.root_folder_id` when creating the connection. Google permits duplicate folder names, so keep the ID. |
| `yandex_disk` | `access_token`, optionally the matching `user_id`. | An empty parent is the Disk root. Returned IDs are relative paths, suitable for the connection's top-level `root`. The [connection path rules](STORAGE_ADAPTERS.md#connection-input) apply to selectable folders and new names. |

For Google, send `{"type":"google_drive","options":{"service_account_credentials":"<service account JSON string>"}}`. If the result includes `{"id":"drive123","name":"Operations"}`, send the same credentials with `"parent":"drive123"` to browse its folders. Keep the parent when creating a child. Creating a shared drive itself is outside this endpoint. If the account can access a specific shared-drive folder by ID, that ID can also be supplied directly as the starting parent.

For example, list the Yandex root with `{"type":"yandex_disk","options":{"access_token":"<token>"}}`. If it returns a folder with ID `Office`, create a child with `{"type":"yandex_disk","options":{"access_token":"<token>"},"parent":"Office","name":"CRM"}`. Use the returned `Office/CRM` as `root` in a separate `POST /api/web/admin/storage/connections` request. The [adapter guide](STORAGE_ADAPTERS.md) explains how to obtain each provider's credentials.

Malformed request bodies or query parameters return `400 invalid_folder`. An unsupported provider or invalid selector returns `400 invalid_storage`. A missing settings grant returns `403 storage_forbidden`, while rejected provider credentials or permissions return `403 provider_forbidden`. A missing parent can return `404 storage_not_found`, an existing Yandex destination `409 storage_conflict`, and a provider outage `503 provider_unavailable`. The usual session, CSRF, size and media-type errors also apply. After a timeout during creation, refresh the parent before retrying. The provider may already have created the folder. These operations have no public integration API or CLI counterpart.

### Verify a new connection

1. Create the connection with the [provider settings](STORAGE_ADAPTERS.md) and retain the returned connection ID. Creating a connection checks its configuration. The Yandex adapter also verifies which Disk owns the token.
2. On a test installation, select that connection as the sole primary for a test purpose. Use `mpcrm storage status <purpose>` to check the selected ID, type and connectivity. A successful transfer with a replica configured can mask a failed primary.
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

Staged files expire after 24 hours. Binding the file clears its deadline. Detaching a bound file makes it eligible for removal. The system [cleanup job](../../mp-backend/internal/postgres/upload_cleanup.go) runs every 15 minutes. It claims one due, unbound file per step. A claimed file cannot be attached or selected for a new repair. A repair that started first protects its file for 20 minutes, longer than the 16-minute maximum duration of the entire repair attempt.

Provider operations run without an open database transaction. Cleanup removes both original destinations, including any interrupted copy, and accepts an already missing object on retry. Only the worker with a live job lease and the current deletion token can finish the step. It removes the upload registration, unused comment reference, file metadata, repairs and any resolved incident in the transaction that advances the job. A failed or interrupted deletion leaves its registration for another attempt after the 20-minute claim expires.

## Operator commands

Run `mpcrm storage status` for all purposes or `mpcrm storage status backups` for one. The other accepted arguments are `files` and `logs`. Commands go through the private Unix control socket. To consume structured output, use `mpcrm --output ndjson storage status`. Read `data.purposes` from the successful terminal result frame. Each entry has a `primary` and a nullable `replica` with connection ID, adapter type, health, reachability and pending-copy count.

| Health | Interpretation |
| --- | --- |
| `healthy` | The connectivity probe succeeded and no repairs are pending for that purpose and destination. |
| `degraded` | The probe succeeded, but at least one copy is awaiting repair. |
| `unavailable` | The latest probe failed or a copy has been awaiting repair for at least an hour. |

Each distinct connection has a two-second probe budget per status invocation, even when several purposes share it. A successful status command reports the observed health, including unavailable destinations. A successful read-only probe does not guarantee a future write or sufficient quota. The CLI reports live assignments. Reassigning a purpose does not cancel repair work on earlier destinations.

## Installation and backup

Compose stores local data under `./mpcrm-data/storage`. Native installations can set `STORAGE_DIR` to an absolute path, otherwise they use `$XDG_STATE_HOME/mpcrm/storage-data` (or `~/.local/state/mpcrm/storage-data`). The daemon needs private, writable staging space for uploads and verified downloads. Provision temporary disk space for concurrent transfers. Native installations using S3, WebDAV or Google Drive need `rclone` in the daemon's executable path and trusted TLS CA certificates.

On first use the daemon binds the local volume to the installation. Keep its hidden `.mpcrm-volume` marker with the stored bytes. Changing the native path or remounting an empty volume cannot silently redirect existing local connections. Restore or move the complete original directory, including its marker. A missing or mismatched local volume leaves other providers available.

Back up the `mpcrm_filestore` and `mpcrm_jobs` PostgreSQL schemas with the database, all retained provider roots, and the private `$XDG_STATE_HOME/mpcrm/filestore/` installation directory with its credential encryption key and volume binding. The Compose server keeps that key on `install-state`. Keep the key separately protected. Restore the matching state, database and file contents together. The catalog and repair queue alone cannot reconstruct bytes. The replica is a parallel copy and does not replace independent point-in-time backups.

On upgrade from the private repair queue, stop the old daemon before starting the new binary. Initialization transactionally registers every pending copy with the shared dispatcher, including work previously leased. File locations, incident age and warning state are preserved. Previously pending repairs become eligible for a new attempt.
