# File storage adapters

The [file storage service](GO_STORAGE.md) owns assignments, file metadata, checksums and repair. An adapter receives a connection and a service-generated key such as `backups/12055ab7-447a-4db4-b988-e918b52116aa`. It transfers that single object and provides a read-only connectivity check. A connection has one root for all purposes. The first upload for a purpose creates its directory as needed. S3 represents these directories as key prefixes.

To choose a Google Drive or Yandex Disk destination before saving a connection, use the [folder navigation and creation endpoints](GO_STORAGE.md#browse-and-create-cloud-folders).

## Connection input

The administration API accepts `type`, an optional `root` string (default `""`) and an `options` object with string values. Creating a connection also takes a display `name`. See the [administration routes](GO_STORAGE.md#administrator-web-api). The following table lists allowed options for manual setup. [Google sign-in](#google-sign-in) and [Yandex sign-in](#yandex-disk) use the separate [OAuth flow](GO_STORAGE.md#storage-provider-sign-in). Omit unused optional values. Each supplied value must be nonempty and at most 16 KiB.

| Type | Required options | Optional options | Destination |
| --- | --- | --- | --- |
| `local` | None | None | Relative to the daemon's private storage directory. An empty root denotes the built-in location. |
| `s3` | `bucket`, `access_key_id`, `secret_access_key` | `region`, `endpoint` | Existing S3 bucket plus the relative root. |
| `webdav` | `url`, `user`, `password` | None | WebDAV collection URL plus the relative root. |
| `google_drive` | `root_folder_id`, `service_account_credentials` | None | Explicit Google Drive folder ID plus the relative root. |
| `yandex_disk` | `access_token` | `user_id` | Token owner's verified Disk ID plus the relative root. |

A nonempty root consists of slash-separated directory names. For local storage, S3, WebDAV and Google Drive, start each name with a letter, number or underscore. The remaining characters can also include combining marks, hyphens, dots and spaces. A name cannot end in a space or dot. Names have at most 128 characters and the full UTF-8 path has at most 512 bytes. Absolute paths, empty components and parent traversal are rejected. The default empty root places `files`, `backups` and `logs` immediately inside the selected destination.

For Yandex Disk, the relative path may contain Unicode display names such as `Office/Отчёты (2026)` or `📁 Архив`. The full path is limited to 512 UTF-8 bytes. The browser accepts new names of up to 255 bytes and rejects empty components, separators, control characters, `.` and `..`. Supply paths relative to the disk, without a `disk:/` prefix.

For example, the following create request addresses objects under the `office/archive` prefix of a pre-existing bucket. Values enclosed in angle brackets stand for secrets supplied at deployment.

```json
{
  "name": "Office archive",
  "type": "s3",
  "root": "office/archive",
  "options": {
    "bucket": "crm-archive",
    "endpoint": "https://objects.example.org",
    "region": "us-east-1",
    "access_key_id": "<access key>",
    "secret_access_key": "<secret key>"
  }
}
```

### Local disk

Run the daemon under an account that owns its storage and staging directories. A local connection cannot select an absolute host path. Rooted directory handles reject symlinks in the connection and purpose path, and opening an object refuses symbolic links. Keep other accounts from creating links, mounts or special files in the tree. Uploads use a private temporary file, synchronize its contents, rename it within the target directory and synchronize the directory. A failed transfer cannot expose a partial object under the requested name.

### S3 and WebDAV

The [S3 adapter in rclone](https://rclone.org/s3/) uses explicit credentials and path-style addressing. The default endpoint is AWS S3 and the default region is `us-east-1`. Set the bucket's actual region when necessary. A custom HTTPS origin selects rclone's `Other` S3 provider. For both AWS and compatible services, rclone signs path-style requests with [AWS Signature Version 4](https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sig-v4-authenticating-requests.html). The application transfers the staged bytes over HTTPS without applying client-side encryption to the object. Configure server-side encryption in the provider's bucket policy when needed. The CRM database protects the connection credentials separately with AES-GCM as described in the [file storage architecture](GO_STORAGE.md). Give the service permission to list the selected prefix and read and write its objects. Larger uploads may require the bucket's multipart upload permissions. The adapter does not create buckets. Instance profiles, session tokens and anonymous access are outside the accepted input.

The [WebDAV adapter in rclone](https://rclone.org/webdav/) uses the generic vendor setting and username/password authentication. Supply the HTTPS URL of a private WebDAV collection. Its path may contain directory names with the same syntax as the root. Reject URLs containing credentials, query strings, fragments, encoded separators or traversal. The probe requests the [WebDAV resource type](https://www.rfc-editor.org/rfc/rfc4918#section-15.9) for the exact URL and relative root, then lists that collection with rclone. Use its final HTTPS address because the authenticated metadata request does not follow redirects. Collections must permit listing, creating subcollections, uploading and reading. Configure trusted endpoints only. When the deployment needs network isolation, restrict daemon egress to the intended storage services.

### Google Drive

#### Google sign-in

Enable the Google Drive API, configure consent and create a [Web application OAuth client](https://developers.google.com/identity/protocols/oauth2/web-server). Register the exact trusted browser origin followed by `/api/web/admin/storage/oauth/google_drive/callback`, for example `https://crm.example.com/api/web/admin/storage/oauth/google_drive/callback`. Configure `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET` together in [System → Environment variables](../ARCHITECTURE.md#installation-variables). Keep this client for the lifetime of the connections. The client is shared across the installation. Each account grants its own access.

Configure the [restricted Drive scope](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) `https://www.googleapis.com/auth/drive`. Check Google’s eligibility, verification and security assessment requirements for your deployment before enabling sign-in. Workspace administrators can also restrict consent.

In [Integrations → Storage](GO_STORAGE.md#storage-provider-sign-in), choose **Google Drive → Sign in with Google**. Read the warning before continuing. This permission allows viewing, creating, changing and deleting files across Drive within the account’s own permissions, including outside the selected folder. CRM uses offline consent and PKCE and verifies the [granted scopes](https://developers.google.com/identity/protocols/oauth2/web-server) before opening the folder picker. Cancel in CRM to stay in the editor without contacting Google.

Choose an existing folder under **My Drive**, **Shared with me** or **Shared drives**. You can also use **Create folder** where permitted. Enter the folder and select **Use this folder**. Matching names show separate IDs. CRM checks [folder capabilities](GO_STORAGE.md#browse-and-create-cloud-folders) again before saving. The subsequent read-only check verifies listing only. File operations use the selected ID as their root and skip shortcuts. Prefer a dedicated folder and check who can access its contents.

Updating CRM does not expand a previous `drive.file` grant. Existing connections continue under the access Google still grants them. Use **Replace credentials** and approve full access to update an existing connection. To choose a different folder, create another connection.

CRM stores the refresh token and the [Drive account permission ID](https://developers.google.com/workspace/drive/api/reference/rest/v3/User) inside the encrypted connection. It resolves the current installation client on demand, including after restart. The daemon obtains short-lived bearers and supplies only the current bearer to rclone. Replacing credentials requires consent from the same account and keeps the stored folder ID. After a grant is revoked, choose **Replace credentials**, sign in, save and check again. An account mismatch leaves the current connection intact.

#### Service account

Enable the Drive API for the Google Cloud project, create a service account, and grant it access to a folder on a shared drive. Give it permission to create files there. MP CRM uses Google's [service account OAuth flow](https://developers.google.com/identity/protocols/oauth2/service-account). It signs a request with the private key to obtain a short-lived access token. This setup needs no browser consent, redirect URI or refresh token. Domain-wide delegation and user impersonation are outside this adapter. Google documents why [service accounts cannot own files in personal My Drive storage](https://developers.google.com/workspace/drive/api/guides/handle-errors#storageQuotaExceeded).

Supply the content of the downloaded Google service account JSON as the string `service_account_credentials`. The required JSON members are `type` set to `service_account`, `client_email` ending in `.gserviceaccount.com`, an RSA PKCS#8 PEM `private_key`, and `token_uri` set to `https://oauth2.googleapis.com/token`. The parser also accepts the standard string members `project_id`, `private_key_id`, `client_id`, `auth_uri`, `auth_provider_x509_cert_url`, `client_x509_cert_url` and `universe_domain`. If supplied, the universe must be `googleapis.com`. Other members and credential types are rejected.

Use the actual folder ID from its Drive URL. The account-relative aliases `root` and `appDataFolder` are rejected. The [Drive adapter](https://rclone.org/drive/#service-account-support) obtains access tokens from Google using the private key and ignores shortcuts. Provision a private folder without duplicate names. To rotate the key, create a new service account key and submit its JSON through the administrator credentials route with the same folder ID and relative root. Check connectivity before retiring the old key.

Concurrent writes to the same Drive root are serialized within one process to avoid creating same-named folders in parallel. For folder browsing, creation and probes, the daemon reuses unexpired Google access tokens in memory for the same credentials, folder, relative root and OAuth scope. An unauthorized response discards the cached token.

The read-only probe checks the folder ID with [Drive `files.get`](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/get), with shared-drive support enabled. It requires a folder on a shared drive that is outside the trash and whose children the account can list. For a nonempty relative root it [searches the selected shared drive](https://developers.google.com/workspace/drive/api/guides/enable-shareddrives#search_for_content_on_a_shared_drive) for each folder name under its expected parent. A missing, inaccessible or ambiguous folder is unavailable. An empty shared folder is a valid destination. The check also requires the rclone executable on the daemon's PATH.

To create the connection through the internal API, keep the service account JSON in a private file. The following example reads it directly into the string expected by the adapter. `CRM_URL` must match the trusted browser origin. `COOKIE_JAR` and `CSRF_TOKEN` belong to a CRM session with the `admin/storage` update grant.

```sh
jq -n --arg folder "$DRIVE_FOLDER_ID" --rawfile account "$GOOGLE_CREDENTIALS_FILE" \
  '{name:"Shared Drive",type:"google_drive",options:{root_folder_id:$folder,service_account_credentials:$account}}' |
  curl --fail-with-body --cookie "$COOKIE_JAR" --header "Origin: $CRM_URL" \
    --header "X-CSRF-Token: $CSRF_TOKEN" --json @- "$CRM_URL/api/web/admin/storage/connections"
```

### Yandex Disk

Register one [Yandex OAuth web application](https://yandex.ru/dev/id/doc/ru/codes/code-url) per installation. Register the trusted browser origin followed by `/api/web/admin/storage/oauth/yandex_disk/callback`, for example `https://crm.example.com/api/web/admin/storage/oauth/yandex_disk/callback`. Grant [Disk information, read and write permissions](https://yandex.ru/dev/yandex-360/disk/rest/ru/concepts/quickstart) (`cloud_api:disk.info`, `cloud_api:disk.read`, `cloud_api:disk.write`). The provider grant covers the entire Disk. The chosen folder limits where CRM stores files.

Set `YANDEX_OAUTH_CLIENT_ID` and `YANDEX_OAUTH_CLIENT_SECRET` in [System → Environment variables](../ARCHITECTURE.md#installation-variables). In **Integrations → Storage**, choose **Yandex Disk** and **Sign in with Yandex**. Each sign-in prompts for account selection and consent. CRM exchanges a single-use code with PKCE on the server. Choose an existing folder or create one, then save. A folder created during setup remains on the Disk even if setup is canceled.

On creation and replacement the [adapter](../../mp-backend/internal/adapters/storage/yandex_oauth.go) checks the numeric owner ID through the [Disk API](https://yandex.ru/dev/yandex-360/disk/rest/ru/reference/capacity) at `https://cloud-api.yandex.net/v1/disk?fields=user.uid`. For browser sign-in it also verifies that the selected directory still exists. The encrypted configuration retains the access token, owner ID and relative path across restarts. Yandex issues a [refresh token with the same lifetime](https://yandex.ru/dev/id/doc/ru/tokens/refresh-client) as the access token. CRM discards the refresh token. If access expires or is revoked, choose **Replace credentials**, sign in with the original account, save and check the connection. Another account requires a separate connection. Removing the shared client disables new sign-ins. Checks and transfers with a valid saved token continue.

#### Manual Yandex tokens

Earlier manual connections and the manual API remain supported independently of the installation client. To [obtain a token manually](https://yandex.com/dev/id/doc/ru/tokens/debug-token), use the same Disk permissions and register `https://oauth.yandex.ru/verification_code` as a redirect URI. Sign in as the Disk owner. Replace an expired or revoked token with another token for the same disk and path. If provided, `user_id` must be a positive decimal string matching the verified owner ID. Credential replacement preserves the original sign-in method.

With the session variables above, submit the token from a private file. The daemon obtains the account ID itself. The application client ID and secret are not connection options.

```sh
jq -Rs '{name:"Yandex Disk",type:"yandex_disk",options:{access_token:(rtrimstr("\n") | rtrimstr("\r"))}}' < "$YANDEX_TOKEN_FILE" |
  curl --fail-with-body --cookie "$COOKIE_JAR" --header "Origin: $CRM_URL" \
    --header "X-CSRF-Token: $CSRF_TOKEN" --json @- "$CRM_URL/api/web/admin/storage/connections"
```

The native adapter uses the Disk REST API to obtain a signed upload or download link. The OAuth token goes only to the API. Signed transfers use HTTPS Yandex hosts in the `yandex.net`, `yandex.ru` and `yandex.com` domains. The adapter confirms the uploaded size and SHA-256 through the API, allowing up to 30 seconds for the provider's metadata to become visible. An unconfirmed write is reported as a failure and can be verified again by repair.

## Deployment and failure behaviour

The daemon needs a trusted `rclone` executable on its PATH for S3, WebDAV and Google Drive. The Go development container installs rclone and CA certificates. Install both in native deployments. Local disk and Yandex Disk do not require the executable. Commands run without a shell or a user configuration file. Each child receives only that connection's typed settings and the operator's `SSL_CERT_FILE` or `SSL_CERT_DIR`, if set. It cannot inherit unrelated rclone profiles or flags. WebDAV passes the plaintext password to [rclone obscure](https://rclone.org/commands/rclone_obscure/) through stdin. The resulting representation is reversible and must be protected as a secret. Process environments are visible to privileged local users. Run the daemon under a dedicated account and restrict host access accordingly.

Downloads stage into a new private file. For each transfer, the service passes the staged or recorded file size to the adapter as its byte ceiling. The adapter enforces it even if the remote reports an incorrect length. Lowering the [new upload limit](GO_STORAGE.md#integration-api) preserves access to prior files. The service verifies the expected checksum before consumers receive bytes. Transfers respect caller cancellation and have a ten-minute upper bound. The adapter's read-only probe has a 15-second upper bound and callers can impose a shorter deadline. S3 probes list the configured prefix. WebDAV and Google Drive probes check that the configured collection can be listed. For a useful pre-upload status on WebDAV or Drive, provision that directory in advance. Missing S3 prefixes can be listed inside an existing bucket. Yandex Disk checks the nearest readable ancestor when the provider confirms that the selected subdirectory is missing. Local probes can likewise use the nearest existing directory beneath the configured storage base. A missing base reports unavailable. Probe success does not establish available quota, write permission or the presence of a specific file.

A connection's destination identity excludes credentials. URL comparisons normalize DNS host case, default HTTPS ports and trailing collection slashes. WebDAV combines the endpoint path and the relative root before comparison. Google uses the folder ID and Yandex uses its verified account ID. Provider DNS aliases, alternate API hosts, alternate Drive paths to the same folder, filesystem mounts and case folding on a particular server can still identify the same underlying data. Administrators choosing a replica must use physically independent destinations appropriate to their failure model.

## Record directory markers

Adapters implement dedicated creation, removal and lookup operations for [record directory markers](GO_STORAGE.md#record-file-layout). Ordinary file transfer keys cannot address the marker. Verify its owner before use or removal. For creation use an empty or missing directory, keep existing markers and read back the result. A marker must be a JSON object with one valid `recordId` and fit in 256 bytes. Local disk publishes by linking a completed temporary file. Yandex Disk requests creation without replacement and checks the observed MD5 when deleting. The rclone drivers use `copyto --ignore-existing` and read the marker before deleting it. A concurrent external edit between those calls cannot be excluded. Restrict writes to the CRM process.

### Finding renamed record directories

During [recovery](GO_STORAGE.md#recover-a-manually-renamed-record-directory), the adapter can look for a record directory immediately under the original object. An adapter returns a single name. It has no authority to move or delete the candidate. The local adapter lists a rooted directory. S3, WebDAV and Drive use a one-level `rclone lsjson` directory listing limited to 16 MiB. Yandex Disk pages through directory entries using the verified account. For a renamed directory the adapter checks sibling markers within the recovery budget. The same ambiguity, time and entry limits apply to all providers. Older UUID-suffixed directories retain their original lookup method.

## Removing file copies

The [cleanup operation](../../mp-backend/internal/core/storage/remove.go) accepts a file already reserved for deletion. It contacts the original primary and optional replica independently, including destinations with an unconfirmed upload. The [drivers](../../mp-backend/internal/adapters/storage/remove.go) check every segment of [record file keys](GO_STORAGE.md#record-file-layout) and still accept `files/<uuid>`. Backups and logs stay outside this operation. A missing object is a successful retry. An unavailable destination keeps cleanup pending.

Local cleanup opens the guarded volume and the configured directory, checks for a regular file and synchronizes the directory after removal. It can prune empty field, category and record directories. It never removes an entire subtree. Cloud cleanup leaves directories in place. WebDAV, S3 and Google Drive check the target before invoking [rclone deletefile](https://rclone.org/commands/rclone_deletefile/). The Google Drive adapter [disables trash for this operation](https://rclone.org/drive/#drive-use-trash). Provider retention and object versioning policies can still preserve historical versions. Yandex Disk checks the file type and supplies the observed MD5 as a deletion precondition. An asynchronous response requires a follow-up check for absence. A successful cleanup never relies on an unverified operation link.
