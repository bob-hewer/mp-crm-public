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

A successful detached start reports the PID and log path after a status response from that child. A running application reports its component states followed by its own snapshot. With no listener, the CLI checks the instance lock locally. A free or absent lock yields `Server is not running` (exit 0, NDJSON state `stopped`). A held lock yields `Server is running, control interface unavailable` (state `unavailable`). Permission, protocol and mid-stream errors are reported as failures.

`shutdown` streams cleanup progress while components release their resources and active commands finish. Each activated component reports its final state. A successful terminal reply prints `Shutting down` immediately before the application finishes closing the control interface. A cleanup failure returns an error. Repeating the request observes the remaining work under the original ten-second deadline. Disconnecting the client leaves cleanup running. Foreground startup and shutdown by signal use the same local log.

Use the global `--runtime-dir DIR` **before the command** on every call to address a separate instance. The default directory is `$XDG_RUNTIME_DIR/mpcrm`, falling back to `mpcrm-<uid>` under the temporary directory. The instance directory belongs to the caller and has mode `0700`. It holds `control.sock`, a persistent `daemon.lock`, and, for detached launches, the append-only `app.log`. Files and socket have mode `0600`.

CLI exit codes are 0 for success, 2 for invalid arguments and 1 for command, transport or protocol errors. A remote CLI interrupted by SIGINT or SIGTERM exits with 130 or 143 respectively. A foreground application that drains successfully exits with 0. Operational diagnostics go to stderr. Machine output on stdout consists of one complete JSON object per line. An interrupted or truncated stream can contain partial results.

## Typed commands and service output

The application constructs one [CLI](internal/cli/cli.go) and passes it to services during initialization. Each remote command has one subscriber. Its event is a `Command[T]`, where `T` is a struct containing the command's flags. A bound service method satisfies the named Go function type `Handler[T]`. Requests run concurrently, and each command context routes output to its own client. Local `start` and offline help run before a daemon connection is available.

Follow the working `echo` command to add a service:

1. Declare the input in [the catalog](resources/cli/protocol.json). It owns the command name, execution mode, CLI aliases, defaults, input constraints and help. Both CLI and daemon validate the inputs.
2. In [commands.go](internal/cli/commands.go), define an argument struct and a typed command. Its decoder reads canonical values from the normalized inputs. For example, `EchoCommand` produces `EchoArgs` with `Text`, `Count` and `IntervalMs`.
3. Give the service the application's CLI at initialization and subscribe its method. For example, `cli.EchoCommand.Subscribe(bus, service.handle)` checks the handler signature at compile time. Duplicate subscriptions and missing subscribers are startup errors. [Echo service](internal/app/echo.go)
4. Use `bus.Echo(ctx, "message")` for a progress line, or `bus.EchoItem(ctx, name, message, data)` to also send structured fields. Pass the command context through calls to other services. Each line goes to the application console (or detached log) and the calling CLI. For a terminal summary, return `bus.Summary(message, data), nil`. For a successful operation with only progress output, return `cli.Reply{}, nil`. Returning `*cli.CommandError` gives the client a stable domain error code. The CLI writes exactly one terminal result when the handler returns and the connection is writable.

The host passes a lifecycle context to independently running components. During shutdown, component output written with that context goes to the console and clients observing that shutdown. For example, a component can call `bus.Echo(ctx, "Postgres disconnected")` after closing its connection. Completion is recorded when the component returns after cleanup. The initial Go application registers zero business components.

## Wire format and upgrades

The client sends one JSON request to `POST /command` on a Unix socket. In protocol version 2 the service supplies each message and its optional structured data. For example, `mpcrm --output ndjson echo -t Hello -n 1` yields frames like these:

```jsonl
{"type":"event","event":"item","message":"Hello","data":{"index":1,"text":"Hello"}}
{"type":"result","ok":true,"message":"Items sent: 1","data":{"count":1}}
```

A failed terminal frame contains `ok: false` and an `error` object with a code and message. A connection loss before the terminal frame indicates incomplete output. Rebuild the binary after changing the catalog. When upgrading from v1, stop the old daemon with its matching binary, then start the v2 binary. A version mismatch produces `PROTOCOL_MISMATCH`.

## Verify

```sh
gofmt -l .
go vet ./...
go test ./...
go test -race ./...
go test -v -count=1 ./cmd -run 'TestDetachedLifecycleAndClientSignals|TestForegroundSignalDrainsProcess'
```

The Linux process scenarios use isolated private directories and real Unix sockets. They launch a foreground application and competing detached launchers, interrupt streaming clients, verify instance identity and observe process exit after shutdown.
