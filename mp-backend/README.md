# MP CRM Go control interface

`mpcrm` starts the Go application and sends commands to one running instance. This part of the CRM refactoring targets Linux and WSL. It runs locally without PostgreSQL, Redis, S3, or a Compose stack. Startup opens the control socket. Business services and workers have their own lifecycle.

## Build and run

From `mp-backend`, with the Go toolchain specified in `go.mod`:

```sh
go build -o /tmp/mpcrm ./cmd
/tmp/mpcrm --help
/tmp/mpcrm help echo
/tmp/mpcrm start
```

Foreground startup writes logs to the terminal. Use another terminal for commands, or press Ctrl+C to shut down the foreground application. To launch a background instance and stream a diagnostic command:

```sh
/tmp/mpcrm start -d
/tmp/mpcrm status
/tmp/mpcrm --output ndjson echo --text 'report {name}.zip' --count 3 --interval-ms 250
/tmp/mpcrm shutdown
```

A successful detached start reports the PID and log path after a validated status response from that child. Status reports the state of each registered component followed by the application snapshot. This first version registers zero business components. Shutdown prints `Shutdown request accepted` when the running process accepts the request. The process then finishes draining handlers and components within a shared ten-second budget.

Use the global `--runtime-dir DIR` **before the command** on every call to address a separate instance. The default directory is `$XDG_RUNTIME_DIR/mpcrm`, falling back to `mpcrm-<uid>` under the temporary directory. The instance directory belongs to the caller and has mode `0700`. It holds `control.sock`, a persistent `daemon.lock`, and, for detached launches, the append-only `app.log`. Files and socket have mode `0600`.

CLI exit codes are 0 for success, 2 for invalid arguments and 1 for command, transport or protocol errors. A remote CLI interrupted by SIGINT or SIGTERM exits with 130 or 143 respectively. A foreground application that drains successfully exits with 0. Operational diagnostics go to stderr. Machine output on stdout consists of one complete JSON object per line. An interrupted or truncated stream can contain partial results.

## Add a command

1. Add a command entry to [the embedded catalog](resources/cli/protocol.json). Choose `remote` for operations on the running application. Declare the input fields and their CLI aliases, examples, optional intermediate events, and the required result schema. A message's optional text template can refer to required top-level scalar fields such as `{name}`. Escape literal braces as `{{` and `}}`.
2. Implement a service method matching [control.Handler](internal/control/protocol.go). Read normalized parameters with `protocol.Value[T]`, observe the request context, emit declared intermediate items synchronously and return result data or an error. For an expected domain error, return a `*control.CommandError` with a stable code and an English message. Join any request-owned goroutines before returning.
3. Bind the canonical command name to that method when composing the [application host](internal/app/app.go). For example, a service with a `List` method can supply `map[string]control.Handler{"list": reports.List}` to `NewApplicationHost`. The dispatcher checks the remote registrations against the catalog and owns validation and the terminal response. The CLI derives flags, help and output from the same entry. Rebuild the binary after changing metadata.
4. For a command that must run inside the invoking process, use a local catalog entry and register its handler in [the launcher](internal/launcher/local.go). Local commands use the same argument parser and help.

Wire compatibility is versioned by `protocolVersion`. Evaluate changes to wire types, constraints or semantics before deploying new binaries against old processes. Help, CLI aliases and text templates can evolve independently of the wire version.

## Stream and component lifetimes

The client sends one JSON request to `POST /command` over the instance's Unix socket. The response carries zero or more declared events, then a success or error result. Each event is flushed and delivered before reading the next. The client closes the response on the first valid terminal result. A transport failure before that point is an error. Commands are never retried automatically.

The diagnostic `echo` command demonstrates request-owned work. Interrupt a long echo and run `status` from the same terminal to see that the application is still ready. For independently running work, register a function with the [component manager](internal/app/components.go). That function takes a lifetime context and a readiness callback. It signals readiness after initialization, releases its resources on cancellation and returns after cleanup. Bind a separate remote service method to explicitly start or stop it through the manager. Constructors only register components. The request starting a component can finish while the component keeps running. Application shutdown cancels and joins active components.

## Verify

```sh
gofmt -l .
go vet ./...
go test ./...
go test -race ./...
go test -v -count=1 ./cmd -run 'TestDetachedLifecycleAndClientSignals|TestForegroundSignalDrainsProcess'
```

The Linux process scenarios use isolated private directories and real Unix sockets. They launch a foreground application and competing detached launchers, interrupt streaming clients, verify instance identity and observe process exit after shutdown.
