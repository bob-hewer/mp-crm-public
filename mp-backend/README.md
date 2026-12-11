# MP CRM Go control interface

One `mpcrm` binary runs the application or sends a command to a running instance over a private Unix socket. Linux and WSL are supported. Server startup requires working PostgreSQL and Redis connections and a free HTTP port. Help, completion and offline status work without credentials or network services. No business workers or migrations start.

## Development container

The Go development stack requires Linux or WSL, Bash, GNU core utilities, Docker Engine and Docker Compose v2.24.4 or newer. The first build needs access to Docker Hub and the Go module proxy/checksum service. Go, PostgreSQL and Redis come from versioned official images. Docker downloads the Go modules in `go.mod` and verifies them against `go.sum`. No host Go, Python, Node.js or database installation is required.

From the **repository root**, copy `.env.example` to `.env` only if you do not already have one. Set `DB_PASSWORD` and `REDIS_PASSWORD` to private, nonempty values, and restrict file access with `chmod 600 .env`. Compose reads this root file. Each data service receives only its own connection settings. There is no module-local dotenv file or copy of the secrets in the image.

```bash
docker compose up -d
docker compose ps -a
docker compose exec server mpcrm status
docker compose exec server mpcrm postgres status
docker compose exec server mpcrm redis status
docker compose exec server mpcrm echo -t hello -n 1
docker compose restart server
docker compose down
```

Compose runs four containers in one project. The one-shot `install` approves the source revision. The `db` and `redis` services run their official images and verify authenticated connections with `SELECT 1` and `PING`. Compose starts the Go `server` after both services are healthy. The server checks the installer's approval and starts the daemon using `go run ./cmd`. The installer waits for the approved server to answer `mpcrm status` on its private Unix socket before recording success. Expect `install` to exit with code 0 and the other three services to be healthy. Use `docker compose logs install server db redis` for diagnostics.

When replacing the former combined `backend` service, stop it with `docker compose down --remove-orphans` in the same project before starting the new services. Leave out `-v` to retain named volumes. This checkout initializes PostgreSQL 19 on a fresh PostgreSQL data volume. It does not migrate PostgreSQL 18 data or erase an existing cluster on startup. If an older database must be retained, migrate it separately before switching major versions. Redis continues to use its existing data volume.

After editing Go code or container scripts, run `docker compose up -d --build`. A restart alone reuses the installed image. This development version has no database migrations or rollback procedure. The installer rejects previously applied revisions. Compose may already have stopped the previous backend during replacement. To recover, restore the last working source and run `docker compose up -d --build` again.

### Server configuration and HTTP

Only the daemon reads configuration. Native runs from the checkout root or `mp-backend/` load the root `.env` when present. To start from another directory, set `MPCRM_ENV_FILE` to an explicit file or export the settings. Process environment values take precedence. An explicitly empty required variable or a missing explicitly selected file fails startup. Compose supplies the same values through the environment and does not mount a secrets file.

| Setting | Meaning |
| --- | --- |
| `DB_HOST`, `DB_PORT` | PostgreSQL endpoint, defaults to `db:5432` |
| `DB_NAME`, `DB_USER`, `DB_PASSWORD` | Required database and login |
| `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD` | Redis endpoint defaults to `redis:6379`. The password is required |
| `HTTP_HOST`, `HTTP_PORT` | Native HTTP listener, defaults to `127.0.0.1:3300` |
| `HTTP_PUBLISH_PORT` | Compose host port, defaults to `HTTP_PORT`. `0` requests an available port |

Compose binds HTTP on the container interface and publishes it only on host loopback. With defaults, `curl -i http://127.0.0.1:3300/` returns **404**. The HTTP listener has no application routes yet. The control socket is separate, and CLI commands cannot be invoked through the TCP port.

`mpcrm postgres status` and `mpcrm redis status` probe the running daemon's clients on each invocation. A failed probe exits nonzero. `mpcrm status` reports the lifecycle of the daemon itself. The [application startup code](internal/app/services.go) connects the services and starts HTTP before serving CLI requests. The [api package](internal/api/server.go) owns listening and HTTP shutdown. PostgreSQL and Redis own their clients and Cobra commands.

### Custom files and persistent data

The installer and server mount `./mpcrm-data` from beside `docker-compose.yaml` at `/data/mpcrm` with read-write access. Edit instance metadata on the host in `mpcrm-data/custom/`. The server user (`crm`) can read the same files at `/data/mpcrm/custom/` as soon as they are saved. This mount makes files available to the process. Metadata loading and automatic reload have not been implemented yet.

A fresh checkout includes an empty `mpcrm-data/custom/` owned by the checkout user. Git ignores instance data and the Docker build excludes it. When upgrading an existing checkout, move the contents of the old `./custom/` into `./mpcrm-data/custom/`, keeping their directory structure and any existing files. Recreate the server with `docker compose up -d server` to apply the new mount.

| Host path under `mpcrm-data/` | Purpose |
| --- | --- |
| `custom/` | Metadata maintained by the user and readable by the server |
| `installer/` | Installer artifacts, including future migration and rollback plans |
| `files/` | File storage for the future file service |
| `backups/` | Backup files for the future file service |

On startup the installer creates missing artifact directories and preserves existing contents and permissions. New directories inherit the data root's group (normally the checkout user's group). The server account owns `files/` and `backups/`. The installer and server use a group-writable umask so the host user can work with the generated files. For directories provisioned manually, grant the intended writer access. The installer lock, approved revision and revision history remain in the private `install-state` volume. Creating these directories does not generate migrations or schedule backups. Keep independent backup copies outside this checkout.

Other tools can put files in sibling directories under `mpcrm-data/` with suitable permissions. A separate service can mount only the subdirectories it needs. A bind mount exposes one host directory tree. Mount separate host paths at distinct container paths if files must stay in their original locations.

PostgreSQL, Redis and installation history use project-specific named volumes. `docker compose down` retains them. **Adding `-v` removes these named volumes, including the databases.** If reusing an installation created with the former launcher, set `COMPOSE_PROJECT_NAME` in the root `.env` to that installation's existing project name before starting. Use `docker compose ls -a` or `docker volume ls` to identify it. Otherwise Compose defaults to the checkout directory name. Give projects with identical checkout names distinct names when using the same Docker host.

Database ports are published only on 127.0.0.1. To avoid collisions, set `POSTGRES_PORT` and `REDIS_PUBLISH_PORT` per checkout, or use `0` for Docker-assigned ports. With default internal ports, `docker compose port db 5432` and `docker compose port redis 6379` show the host addresses. On an empty PostgreSQL volume, initialization creates the database named by `DB_NAME` and makes the login from `DB_USER` its owner. This login authenticates with `DB_PASSWORD` and has no cluster superuser privileges. Rotate its password in PostgreSQL before updating the matching setting.

`mpcrm` is installed in the container PATH. Run `docker compose exec server mpcrm shutdown` to stream graceful application shutdown. Only the server exits. PostgreSQL and Redis stay available. The name `web` is reserved for the future frontend. No web container, dedicated job worker or administrator login is provisioned in this version.

To check dependency installation from scratch, run `docker compose build --pull --no-cache install`. The build verifies the toolchain version against `go.mod` and compiles the CLI offline after downloading dependencies. The isolated suite `bash scripts/dev/test-go-container.sh` exercises the Compose lifecycle, file persistence and offline Go tests. It uses Python 3 on the test host to check structured output.

## Build and try it

From `mp-backend`, use the Go version in [go.mod](go.mod).

```sh
mkdir -p "$HOME/.local/bin"
go build -o "$HOME/.local/bin/mpcrm" ./cmd
export PATH="$HOME/.local/bin:$PATH"

mpcrm help
mpcrm help echo
mpcrm completion bash
mpcrm status
```

Add the export to your shell profile if needed in new terminals. For a build that stays in the checkout, use `go build -o bin/mpcrm ./cmd` and run `./bin/mpcrm`.

For a native daemon connecting to the Compose databases from the host, override `DB_HOST` and `REDIS_HOST` with `127.0.0.1`, set their ports to the published ports and choose a free `HTTP_PORT`. Run `mpcrm start` in one terminal and execute commands in another. Ctrl+C in the first terminal initiates an orderly shutdown. To run in the background:

```sh
mpcrm start -d
mpcrm status
mpcrm echo -t 'report {name}.zip' -n 3 --interval-ms 250
mpcrm --output ndjson echo -t hello -n 1
mpcrm shutdown
```

A detached parent waits up to 30 seconds for a compatible, ready status from its **own child PID**, then reports the PID and log path. An ordinary command never starts the application. Offline `status` checks the existing lock without creating a runtime directory. A free or absent lock yields `stopped`. A held lock with an unreachable listener yields `unavailable`. Both are valid diagnostic results. Access errors and malformed replies are failures.

Use `--runtime-dir /absolute/path` consistently to address a separate instance. The default is `$XDG_RUNTIME_DIR/mpcrm`, falling back to `mpcrm-<uid>` under the temporary directory. Each instance has a private directory (0700), a socket named `control.sock`, a persistent `daemon.lock`, and an `app.log` for detached startup (0600).

## Following a command and extending a module

[Cobra](https://github.com/spf13/cobra) owns command names, subcommands, aliases, flags, usage and shell completion. Start with the [diagnostic command factory](internal/diagnostic/commands.go) to see all the CLI rules for `echo`. It binds flags to a fresh `EchoOptions`, validates them and calls the supplied action. The [diagnostic service](internal/diagnostic/echo.go) receives those typed options and emits items through a callback.

1. [App](internal/app/app.go) first assembles a lightweight client tree. Help, completion and input errors need no server or socket. The [client action](internal/cli/client.go) for a remote command forwards its original argument tokens.
2. Foreground startup takes ownership of the instance, constructs server-side services, and starts the listener. For each accepted request App builds a **new Cobra tree over the existing service instances**. Flags, output and cancellation belong to that single invocation.
3. The [server-side Cobra adapter](internal/cli/cli.go) executes the same command grammar, bound to the real action. The service adapter writes text to `cmd.OutOrStdout()` or `cmd.ErrOrStderr()`. It can send structured items via `cli.Item` and attach final data with `cli.SetResult`. Returning from Cobra completes the response, including errors from executed hooks. No explicit End is needed.

To add a command to an existing service module, extend that module's factory and its actions. Keep defaults and pure argument checks there so both trees use them. A new module provides `Commands() *cobra.Command` and is connected once during application assembly. Keep business logic and resource ownership in the service. When a service accepts a relative file path, resolve it against `cli.WorkingDir(cmd.Context())` without changing the daemon's working directory.

[The integration example](internal/app/module_linux_test.go) connects a [test-only counter module](internal/app/testdata/counter/counter.go) through that public boundary. It reads a seed file, keeps state between requests and stops explicitly during App cleanup. It is not a command shipped by `mpcrm`.

## Protocol and lifecycle

One command uses one `POST /command` on the Unix socket. Protocol **3** sends JSON in this shape:

```json
{"version":3,"args":["echo","-t","hello","-n","1"],"cwd":"/home/operator"}
```

The transport removes recognized local transport flags while preserving the other argument tokens, including `--` and values that look like flags. The server validates the arguments using its remote command tree. Local startup, help and completion cannot be invoked through RPC.

The response is newline-delimited JSON. An `output` frame carries an exact UTF-8 stdout or stderr chunk. An `item` carries structured data and optional human-readable text. Exactly one `result` frame carries the exit code and optional data or error. For example, a successful echo produces:

```jsonl
{"type":"item","data":{"index":1,"text":"hello"},"text":"hello"}
{"type":"output","stream":"stdout","text":"Items sent: 1\n"}
{"type":"result","exitCode":0,"data":{"count":1}}
```

In text mode each output chunk goes to the corresponding terminal stream. With `--output ndjson`, stdout carries complete frames, including command stderr. A disconnect before the result is a failure even after useful output has arrived. Command output is private to the requesting client. Process diagnostics go to the server's own log. If that writer stalls, its bounded queue can drop diagnostics so shutdown can still meet its deadline. This queue is separate from the command response.

Requests are limited to 64 KiB and frames to 1 MiB. Connection setup has a 2-second timeout, HTTP request reads and response headers use 5 seconds, and each server write and flush has a 5-second budget. There is no overall timeout for a healthy streaming command.

`shutdown` and foreground termination signals start the same cleanup. Ordinary requests are cancelled, services stop under App's ownership, and shutdown callers wait for cleanup without counting themselves as active work. A disconnected initiator does not cancel cleanup. The single 10-second budget includes time for final replies and HTTP drain. A successful shutdown result means application cleanup finished. The socket and process close afterward.

Exit codes are 0 for success, 2 for invalid usage, and 1 for an ordinary operation, transport or protocol failure. A domain error can specify an exit code from 1 to 255. Interrupting a CLI invocation returns 130 for SIGINT or 143 for SIGTERM. A foreground application that shuts down cleanly on a signal returns 0.

**Upgrading from protocol 2** requires stopping the old daemon with its matching binary before starting this one. There is no automatic restart or fallback between versions.

## Verification

```sh
gofmt -l .
go vet ./...
go test -count=1 ./...
go test -race -count=1 ./...
go test -v -count=1 ./cmd
```

Offline tests cover local commands, the TCP listener and the Unix control protocol. The Compose integration suite also runs `go test -count=1 ./cmd -services` against its fixture databases in an isolated container. These process tests exercise foreground and detached startup, failed credentials, HTTP bind conflicts, signals and shutdown.
