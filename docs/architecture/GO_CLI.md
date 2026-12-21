# MP CRM operator CLI

Use `mpcrm` on Linux or WSL as the account that owns the daemon. The [private Unix socket](../ARCHITECTURE.md#unix-protocol-and-shutdown) grants operator access, including metadata publication and login recovery. Keep access to the runtime directory private. The CLI does not require a web session or an API token.

Examples use the executable directly. In the [development stack](../../mp-backend/README.md#development-container), prefix commands with `docker compose exec -T server`. Compose already runs the daemon. For a container running the [backend preview](../RELEASING.md#go-backend-preview), use `docker exec <container> mpcrm status` and the same prefix for subsequent commands.

## Command index

| Task | Commands | Availability |
| --- | --- | --- |
| [Discover the interface](#local-commands) | `help`, `version`, `completion` | Local |
| [Manage the process](#process-control) | `start`, `status`, `shutdown` | Start locally, inspect online or offline, stop through the socket |
| [Check and apply installation changes](#migration-and-maintenance) | `migrate status`, `migrate` | Check through the socket, apply with application services offline |
| [Pause for backup](#maintenance-enter-and-leave) | `maintenance enter`, `maintenance settings-snapshot`, `maintenance leave` | Through the socket |
| [Remove disposable cache entries](#cache-clear) | `cache clear` | Manual maintenance only |
| [Check data services](#connection-probes) | `postgres status`, `redis status` | `ready` |
| [Inspect jobs and files](#jobs-and-storage) | `jobs status`, `storage status` | `ready` |
| [Read and publish definitions](#metadata) | `metadata status`, `metadata view`, `metadata save`, `metadata apply`, `metadata purge` | `ready` |
| [Reset address restrictions](#iam-unblock-ip) | `iam unblock-ip` | `ready` |
| [Test command streaming](#echo) | `echo` | `ready` |

## Global options

`mpcrm [--runtime-dir PATH] [--output text|ndjson] COMMAND [ARGUMENTS]`

| Option | Meaning |
| --- | --- |
| `--runtime-dir PATH` | Absolute path to this instance's runtime directory. Use the same path for startup and each client. |
| `--output text` | Default human-readable mode. Required for `start`. |
| `--output ndjson` | Emit [one JSON frame per line](#output-and-exit-codes) for remote commands and offline `status`. Local help, version and completion retain their own formats. |
| `-h`, `--help` | Show help for the root or the selected command. |
| `-v`, `--version` | Show the local version at the root. |

The default directory is `$XDG_RUNTIME_DIR/mpcrm`. If the variable is empty, the CLI uses `mpcrm-<uid>` under the system temporary directory. The owner needs a private directory with mode `0700`. Startup creates it if absent. It holds `control.sock`, `daemon.lock` and, for detached starts, `app.log` with mode `0600`. The lock file can remain after a clean exit.

Changing `--runtime-dir` selects another control socket. The installation state, databases and storage have [separate settings](../../mp-backend/README.md#server-configuration-and-http). Never assume that a second runtime directory isolates another installation.

### Local commands

`mpcrm` and `mpcrm help` show the command tree. Use `mpcrm help <command> [subcommand]` or append `--help`. A bare group such as `mpcrm metadata` shows its help. **Bare `mpcrm migrate` performs an operation.** Use `mpcrm migrate --help` for its options.

`mpcrm version`, `mpcrm --version` and `mpcrm -v` print the local build identifier, which can differ from the daemon's build. The protocol number in `status` identifies the wire format.

Use `mpcrm completion <shell> [--no-descriptions]` to write a completion script to stdout. Supported shells are `bash`, `fish`, `powershell` and `zsh`. The optional switch omits completion descriptions.

```bash
mpcrm help metadata save
mpcrm migrate --help
mpcrm version
source <(mpcrm completion bash)
```

## Process control

### Start

`mpcrm start [-d | --detach]` is the only command that launches a daemon. By default the daemon runs in the foreground. Use a second terminal for commands. Ctrl+C or SIGTERM starts orderly shutdown.

The daemon reads [configuration](../../mp-backend/README.md#environment-variables) once. A persistent manual pause lets the control socket start without probing PostgreSQL or Redis. Otherwise the daemon connects to both and checks the installation. Pending installation work leaves the socket available. Invalid configuration, a connection failure during startup or an HTTP bind failure can prevent startup entirely.

After successful checks the application starts the session monitor and background workers. `HTTP_ENABLED` controls the browser and integration APIs independently of the workers. The control socket is separate from application HTTP.

`mpcrm start -d` launches a child in a new session and appends its logs to `app.log`. The parent waits up to 30 seconds for a compatible control reply from **its own child PID**. It accepts a live state other than `stopping`, including `maintenance`, `migration_required` and `migration_failed`. It reports the observed state, PID, instance ID and log path. If startup fails, the parent attempts to terminate its child. A failed start can take longer than the probe deadline while the parent waits for that child to exit. Another daemon holding the same directory causes an `already_running` error.

**A successful detached start confirms control access.** Read `applicationState` and check the data services before directing application traffic to the daemon.

### Status

`mpcrm status` reports this process's state without querying the data services. A live result has `data.applicationState`, `instanceId`, `pid`, `protocolVersion` and `uptimeMs`. The optional `hint` suggests an operator action and `lastError` describes a failed operation. The instance ID and uptime belong to the process and survive a pause and resume.

For [installation settings](../ARCHITECTURE.md#installation-variables), `settingsRevision` identifies the accepted configuration. `settingsRestart` identifies the latest restart attempt when present. During a [browser address change](../OPERATIONS.md#browser-access-and-proxies), `settingsLoginOrigin` gives the destination for administrator sign-in. The accepted revision stays unchanged until confirmation. A rollback adds `settingsFailure` with a safe reason. If even the previous configuration failed to start, `lastError` explains the second failure.

The boolean `bundledDataServices` reports whether the selected hosts are `db` and `redis`, both ports match the original inputs and PostgreSQL uses the original database name. The [backup tool](../OPERATIONS.md#create-and-verify-a-backup) also checks that those inputs match the dedicated containers. This flag remains available in maintenance and says nothing about reachability. Use [connection probes](#connection-probes) for that.

If the socket is missing or refuses the connection, the client checks the instance lock without creating files. The offline result contains just `data.applicationState`. Both offline states can return exit code 0. Permission errors, incompatible replies and broken streams remain errors.

### Shutdown

`mpcrm shutdown` asks the daemon to stop, cancels ordinary CLI work and waits for cleanup. The daemon drains application HTTP and WebSocket connections and stops workers before closing the data clients. Its overall shutdown budget is ten seconds. A successful response includes `data.state="stopping"`, `instanceId` and `pid`. The process exits and releases the socket after the response. A lost client does not cancel shutdown.

The manual pause survives shutdown. PostgreSQL and Redis continue running. To stop CRM activity temporarily and keep the control socket, use [maintenance](#maintenance-enter-and-leave).

## Application states

| `applicationState` | Interpretation and next step |
| --- | --- |
| `stopped` | Offline and no process holds the lock. Start the intended instance. |
| `unavailable` | Offline with the lock held. Check startup progress and logs before retrying. |
| `ready` | Application services are active. Check dependencies or a particular HTTP route separately. |
| `migration_required` | Run `mpcrm migrate status`. If it reports `required`, run `mpcrm migrate --start`. |
| `migration_failed` | Inspect the reported stage and server logs. Correct the cause before retrying migration. |
| `start_pending` | Migration finished without activation, or activation failed. Resolve the cause and run `mpcrm maintenance leave`. |
| `applying_settings`, `restoring_settings` | CRM is restarting services with a checked configuration or returning to the accepted one. Wait for the result before taking a backup. |
| `awaiting_address_login` | Sign in as an administrator on the prepared address. Ordinary traffic, jobs and competing operator actions remain paused. Status and shutdown remain available. |
| `draining` | Work is still stopping. Wait before taking any backup. |
| `maintenance` | The manual pause is active. Leave the backup tool in control and use only `status` for monitoring. |
| `maintenance_failed` | Drain or pause recovery failed. Do not copy data. Check logs and state directory access, restart the daemon and confirm the pause again. |
| `migrating`, `clearing_cache`, `starting` | An operator action is in progress. Wait for its result and check status. |
| `stopping` | Shutdown has begun. Wait for exit. |

## Migration and maintenance

The [operator controller](../../mp-backend/internal/app/maintenance.go) serializes installation setting changes, migration checks, migrations, pause changes and cache clearing. A competing operation fails immediately. Top-level `status` and `shutdown` remain callable during an operation. While `maintenance_failed` persists, use those two commands for diagnosis and shutdown.

### Migrate

`mpcrm migrate status` opens a temporary PostgreSQL connection. It checks metadata, installation state, keys, service schemas and system schedules without applying changes. It reports `current` with `data.required=false` or `required` with `data.required=true`. Both are successful checks. An error means the check could not establish compatibility. A current installation can still be paused.

`mpcrm migrate [--start]` runs [installation and verification](../../mp-backend/internal/app/installation.go) in the daemon. It publishes the catalog, installs or upgrades queues and file storage, sets up required schedules and binds session storage. It creates private keys on first installation. Preserve existing keys and the matching database together.

| Starting state | `mpcrm migrate` | `mpcrm migrate --start` |
| --- | --- | --- |
| `migration_required`, `migration_failed` or `start_pending` | On success, stay offline in `start_pending`. | On success, activate services and report `ready`. |
| `maintenance` | Apply changes and keep the manual pause. | Rejected. Only `maintenance leave` releases the pause. |
| `ready` | Pause first. | Pause first and use plain `migrate`. |

The migration check has a 90-second budget. The daemon allows a separate 90 seconds to apply and verify changes. Activation has its own checks. Installation spans several transactions and durable files. If a later stage fails, earlier work can remain committed. Correct the reported failure and retry. Losing the client does not cancel an active migration. Reconnect and inspect `status` before deciding whether to retry.

A successful migration returns the same status fields as `mpcrm status`. The `start_pending` state lasts for this process. For a pause that must survive a restart, use `mpcrm maintenance enter`.

### Maintenance enter and leave

`mpcrm maintenance enter` persists the pause under `metadata/maintenance` in the [installation state directory](../../mp-backend/README.md#custom-files-and-persistent-data). It blocks new application commands, stops job dispatch and drains HTTP, WebSockets and admitted CLI work. It waits for the workers, session monitor and data connections to close. Long-running commands can delay the drain. If the client disconnects, the daemon continues. Repeating `enter` in `maintenance` is safe.

`mpcrm maintenance leave` accepts `maintenance` or `start_pending`. It rechecks the installation and starts services in the same process using its loaded settings. A failed resume from `maintenance` attempts to restore the persistent pause. Failure from `start_pending` leaves the process in that state. Check the resulting state and any error. A successful `enter` or `leave` returns the status fields.

`mpcrm --output ndjson maintenance settings-snapshot` requires manual maintenance. It returns `data.accepted` as a base64-encoded encrypted snapshot or `null` when no settings file exists. The daemon authenticates the stored version before sealing the accepted inputs without restart diagnostics. The original file and its key remain unchanged. The command never returns the key.

The [host backup CLI](../OPERATIONS.md#backup-and-recovery) coordinates these commands with dedicated Compose databases. Docker control remains on the host. For a [manual pause](../../mp-backend/README.md#pausing-for-a-backup), wait for `enter` to succeed and verify `maintenance`. Other applications and database clients can still write. Avoid migration and cache operations until the copy has finished.

### Cache clear

`mpcrm cache clear` is available only in `maintenance`. It opens a temporary Redis connection and removes this installation's disposable session and preference cache keys in batches. The result gives actual removal counts in `data.sessions` and `data.preferences`. A failure can leave partial progress. Check status and repeat the command while paused.

The operation preserves durable logins, drafts, draft command receipts and other installations' keys. Normal expiry continues. Use a separate cache maintenance window. The following sequence stops at the first failed command.

```sh
mpcrm maintenance enter &&
  mpcrm cache clear &&
  mpcrm maintenance leave &&
  mpcrm status
```

## Application commands

These commands run in the daemon and require `ready`. The client forwards arguments to the instance selected by its runtime directory. The daemon uses its own credentials, database connections and paths.

### Connection probes

`mpcrm postgres status` pings the application's PostgreSQL pool. `mpcrm redis status` requires an authenticated `PONG`. Each probe has a three-second timeout. Success returns `data.connected=true`. Check the command's exit code on failure.

```sh
mpcrm --output ndjson status
mpcrm postgres status
mpcrm redis status
```

### Jobs and storage

`mpcrm jobs status [group]` returns all groups or the exact named group. The built-in groups are `workflows`, `webhooks`, `mail`, `bulk` and `storage`. An unknown group fails. Each entry in `data.groups` contains `group`, `queued`, `running`, `succeeded`, `failed`, `canceled`, `oldestAgeSeconds` and an optional `oldestQueuedAt`. Use the [jobs API](GO_JOBS_API.md) for individual runs and queue settings.

`mpcrm storage status [files|backups|logs]` inspects one purpose or all three. Each entry in `data.purposes` contains `purpose`, `primary` and a nullable `replica`. A connection reports `id`, `type`, `health`, `reachable` and `pendingCopies`. Distinct connections are probed in parallel with a two-second timeout per connection. A successful report can include `degraded` or `unavailable` destinations. See the [storage health definitions](GO_STORAGE.md#operator-commands).

```sh
mpcrm jobs status bulk
mpcrm --output ndjson storage status backups
```

### Metadata

| Command | Behavior |
| --- | --- |
| `mpcrm metadata status` | Print the active publication digest. |
| `mpcrm metadata view` | Print the manager snapshot as JSON, including `revision`, `objects`, `fieldTypes` and `relationTargets`. |
| `mpcrm metadata save <publication> <object-documents-json>` | Publish one nonempty JSON map of object keys to complete installation documents at the expected digest. |
| `mpcrm metadata apply` | Validate and publish compatible changes from files in the daemon's metadata directory. |
| `mpcrm metadata purge <publication> <object> [field] --confirm` | Permanently remove a qualifying archived object or field and reserve the retired name. |

All except `view` print a digest and return `data.revision`. `view` writes the JSON document to stdout. In NDJSON mode concatenate the `text` of stdout `output` frames in order before decoding the document. Its successful `result` has no `data`.

The following example creates `Note` on an installation where the key is unused. Review the current catalog before saving. Supply the JSON as one quoted argument. Include all intended properties of each submitted document. Other objects remain outside the submission.

```sh
mpcrm metadata view
revision=$(mpcrm metadata status) &&
  mpcrm metadata save "$revision" '{"Note":{"fields":{"body":{"type":"long_text"}}}}'
```

A stale digest rejects the change. Review the current version and reconcile the edits before resubmitting. The [publication contract](GO_METADATA.md#saving-an-object) describes validation, protection and concurrency. Keep credentials and unrelated private data out of command arguments.

Use `mpcrm metadata apply` after an intentional file edit on a running installation. If an unpublished change prevents startup, use [migration](#migrate). A failed publication can require inspecting the daemon log for details.

**Purge is irreversible through the application.** Review [eligibility and permanent removal](GO_METADATA.md#permanent-removal-by-the-operator) and verify the exact digest before using `--confirm`. Omitting the field selects the entire object. A missing confirmation fails on the daemon.

### IAM unblock IP

`mpcrm iam unblock-ip IP` clears the login restrictions, failure count and escalation history for one source address. Supply a single IPv4 or IPv6 literal without a port, prefix length or zone. An IPv4-mapped IPv6 address is normalized to IPv4. The response includes `data.ip`. An address with no recorded restriction can also succeed. Account-specific limits remain in force. See [password sign-in limits](AUTHENTICATION.md#password-sign-in-limits-in-go).

```sh
mpcrm iam unblock-ip 192.0.2.10
mpcrm iam unblock-ip 2001:db8::10
```

### Echo

`mpcrm echo -t TEXT [-n COUNT] [--interval-ms MS]` tests streaming and cancellation without modifying CRM data.

| Option | Accepted value |
| --- | --- |
| `-t`, `--text` | Required string. An explicitly empty string is allowed. |
| `-n`, `--count` | 1 through 10,000, default 3. |
| `--interval-ms` | 0 through 5,000, default 100. The first item is sent immediately. |

Each `item` has a one-based `data.index` and `data.text`. The command prints a summary and returns `data.count`.

## Output and exit codes

In text mode the client renders display lines on stdout, preserves command stdout and stderr separately, and reports a terminal error on stderr. In NDJSON mode all protocol frames go to stdout. Local diagnostics can still go to stderr. Keep the two streams separate.

For example, `mpcrm --output ndjson echo -t hello -n 1` produces these frames. JSON member order is immaterial.

```jsonl
{"type":"item","data":{"index":1,"text":"hello"},"text":"hello"}
{"type":"output","stream":"stdout","text":"Items sent: 1\n"}
{"type":"result","exitCode":0,"data":{"count":1}}
```

Only a terminal `result` establishes completion. A failed remote result has a nonzero `exitCode` and an `error` with `code` and `message`. The client may fail before receiving any frame. If the connection breaks after execution starts, inspect state before retrying a change. The client never replays requests automatically.

For a readiness check with Bash and Python 3, require both a successful command and the expected final result.

```bash
set -o pipefail
mpcrm --output ndjson status |
  python3 -c '
import json, sys
frames = [json.loads(line) for line in sys.stdin]
last = frames[-1] if frames else {}
ready = (last.get("type") == "result" and last.get("exitCode") == 0
         and last.get("data", {}).get("applicationState") == "ready")
sys.exit(0 if ready else 1)
'
```

The serialized request, including the argument array and caller directory, is limited to 64 KiB. Each response frame, including its newline, is limited to 1 MiB. Output text can span frames. See the [Unix protocol](../ARCHITECTURE.md#unix-protocol-and-shutdown) for transport deadlines and shutdown behavior.

| Executable exit code | Meaning |
| --- | --- |
| `0` | Command completed successfully. Inspect the returned state or report before deciding that a service is healthy. |
| `1` | Ordinary operation, startup or transport failure. |
| `2` | Invalid usage, such as a missing required argument or an invalid option. |
| `130`, `143` | Client interrupted by SIGINT or SIGTERM, respectively. A foreground daemon that shuts down cleanly can return 0. |

A remote command can supply its own nonzero code up to 255. The development container [wrapper](../../deploy/go-dev/mpcrm) uses `go run`, which can return 1 for a nonzero executable exit. Use the terminal frame when available.

### Troubleshooting

| Error or symptom | What to check |
| --- | --- |
| `INVALID_USAGE` | Check `mpcrm help` for the command, required flags and positional arguments. |
| `APPLICATION_RUNNING` | Check `status`. Pause before applying migrations or clearing the cache. Avoid a second resume. |
| `APPLICATION_PAUSED` | Check the state table. Application commands require `ready` and a manual pause prevents `migrate --start`. |
| `OPERATION_IN_PROGRESS`, `APPLICATION_STOPPING` | Wait for the active operation or process exit. Commands are never queued for a later resume. |
| `INSTALLATION_FAILED`, `MIGRATION_CHECK_FAILED`, `MIGRATION_FAILED` | Read the reported stage and server logs. Check configuration, keys, installation state, schema and connectivity before retrying. |
| `MAINTENANCE_FAILED`, `RESUME_FAILED` | Check state directory permissions, service availability, installation checks and HTTP port ownership. Verify the state before taking further action. |
| `CACHE_CLEAR_FAILED` | Review reported counts and Redis connectivity. Retry during maintenance. |
| `SETTINGS_SNAPSHOT_FAILED` | Check the original settings file and its matching private key before retrying. |
| `POSTGRES_UNAVAILABLE`, `REDIS_UNAVAILABLE` | Check the daemon's own settings, service availability and credentials. |
| `IAM_RESET_UNAVAILABLE` | Verify database availability before retrying the address reset. |
| `SHUTDOWN_FAILED` | Inspect logs and the runtime lock. Cleanup may have failed or exceeded its deadline. |
| `CANCELLED`, missing terminal result | Inspect the daemon and the operation's durable outcome before retrying. |
| `INVALID_REQUEST`, `REQUEST_TOO_LARGE`, `PROTOCOL_MISMATCH` | Check request size and use a compatible client and daemon. |
| `INTERNAL_ERROR` | Check daemon diagnostics for the underlying operation failure, including a rejected metadata change or an unknown job group. |
