# MP CRM Go control interface

One `mpcrm` binary runs the application or sends a command to a running instance over a private Unix socket. Linux and WSL are supported. Starting the process opens its control interface. It does not start business workers, run migrations, or require PostgreSQL, Redis, S3 or Compose.

## Development container

The Go development stack requires Linux or WSL, Bash, GNU core utilities, Docker Engine and Docker Compose v2.24.4 or newer. The first build needs access to Docker Hub and the Go module proxy/checksum service. Go, PostgreSQL and Redis come from versioned official images. Docker downloads the Go modules in `go.mod` and verifies them against `go.sum`. No host Go, Python, Node.js or database installation is required.

From the **repository root**, copy `.env.example` to `.env` only if you do not already have one. Set `DB_PASSWORD` and `REDIS_PASSWORD` to private, nonempty values, and restrict file access with `chmod 600 .env`. Compose passes this root file to both services as environment variables. There is no module-local dotenv file or copy of the secrets in the image.

```bash
bash scripts/dev/test-up.sh
bash deploy/refactor.sh compose ps -a
bash deploy/refactor.sh compose exec backend mpcrm status
bash deploy/refactor.sh compose exec backend mpcrm echo -t hello -n 1
bash deploy/refactor.sh compose port backend 5432
bash deploy/refactor.sh compose port backend 6379
bash scripts/dev/test-down.sh
```

Use the startup script for both first installation and updates. It builds the checkout, starts the one-shot `install` service, and waits for its decision before asking Compose to create, resume or replace `backend`. Both containers use the same image. The installer checks `mpcrm` on PATH and grants startup for the image's source revision. The backend waits for this grant, starts PostgreSQL and Redis, checks authenticated connections, and runs `mpcrm start` in the foreground via `go run ./cmd`. The installer checks the serving revision, contacts the daemon through its private Unix socket, and verifies both data services before recording success and exiting with code 0. An exited installer alongside a healthy backend is the expected steady state. No container needs the host Docker socket.

Run the same startup command after editing the sources. An unchanged, healthy backend keeps its process. New source or container scripts produce a new revision. The installer refuses a return to a previously applied revision before replacing the running backend. This first version has no database migrations or rollback procedure. An unsuccessful update is reported and is not recorded as installed. The previous process may already have stopped. The installer does not promise automatic recovery.

To recheck dependency installation from scratch, run `bash deploy/refactor.sh compose build --pull --no-cache backend`. The build verifies the toolchain version against `go.mod` and compiles the CLI with networking disabled after downloading the dependencies. The isolated integration suite, `bash scripts/dev/test-go-container.sh`, also runs the Go tests offline. The suite itself uses Python 3 on the test host to check structured output.

The wrapper selects a Compose project from the absolute checkout path. To select a different project set `COMPOSE_PROJECT_NAME` consistently for all commands. Private named volumes retain PostgreSQL, Redis and installation history across stops and container replacements. To use several worktrees at once, choose distinct host ports in each root `.env` (`POSTGRES_PORT`, `REDIS_PUBLISH_PORT`, or `0` for Docker-assigned ports). Defaults are the database service ports, normally 5432 and 6379. Both are published only on 127.0.0.1. Use the configured database user, database name and passwords when connecting. PostgreSQL creates its role on first initialization. Rotate an existing database password in PostgreSQL before updating the matching setting.

`mpcrm` is installed in the **container** PATH. Use `bash deploy/refactor.sh compose exec backend mpcrm shutdown` to watch graceful application shutdown. The supervisor then stops the data services and exits. A new startup reuses the data. Use `bash deploy/refactor.sh compose logs backend` for startup or shutdown diagnostics. No HTTP application, frontend, worker or administrator login is provisioned in this version.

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

Run `mpcrm start` in one terminal and execute commands in another. Ctrl+C in the first terminal initiates an orderly shutdown. To run in the background:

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

The process tests use real Unix sockets, isolated runtime directories and child processes. They run without a CRM test stack.
