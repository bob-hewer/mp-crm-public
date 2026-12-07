# Files

The [blob storage port](../../app/server/src/mp_crm/files/i_storage.py) separates content transfer from database metadata. The [configured adapter](../../app/server/src/mp_crm/files/storage.py) supports a private local directory or an S3-compatible bucket. Uploads use bounded streaming and carry a checksum. The stored backend identifier and blob key determine where retrieval must read.

The S3 adapter keeps one asynchronous SDK client per application container. The configured endpoint, path prefix and region are authoritative. If the S3 client cannot start, the availability check reports failure and existing local attachments remain accessible. Requests use path-style addressing, explicit credentials and signed payloads. A provider failure ends the request. Streaming uploads validate the given size and SHA-256 against a temporary file before passing it to the SDK. Downloads close the response body when the consumer finishes, fails or cancels.

[Attachment services](../../app/server/src/mp_crm/core/collaboration/attachments.py) validate object and record context, stage uploads and bind references to records or field values. The [HTTP layer](../../app/server/src/mp_crm/api/collaboration_routes.py) has separate paths for metadata, preview or retrieval and explicit download. Access checks are evaluated through authorized record or uploader context.

The [cleanup worker](../../app/server/src/mp_crm/workers/blob_cleanup.py) handles eligible unbound content. Backup of a deployment must account for both database references and blob contents. See [operations](../OPERATIONS.md).
