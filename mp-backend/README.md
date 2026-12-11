# MP CRM Go control interface

`mpcrm` starts the Go application and sends commands to one running instance. This part of the CRM refactoring targets Linux and WSL. It runs locally without PostgreSQL, Redis, S3, or a Compose stack. Startup opens the control socket. No business services are initialized yet.

## Build and run

From `mp-backend`, with the Go toolchain specified in `go.mod`:

```sh
go build -o /tmp/mpcrm ./cmd
/tmp/mpcrm --help
/tmp/mpcrm help echo
/tmp/mpcrm start
```

To run the binary as `mpcrm` from any directory:

```sh
mkdir -p "$HOME/.local/bin"
go build -o "$HOME/.local/bin/mpcrm" ./cmd
export PATH="$HOME/.local/bin:$PATH"
mpcrm help echo
```

If `~/.local/bin` is missing from your PATH in new terminals, add the export line to your shell profile.

Foreground startup writes logs to the terminal. Use another terminal for commands, or press Ctrl+C to shut down the foreground application. To launch a background instance and stream a diagnostic command:

```sh
/tmp/mpcrm start -d
/tmp/mpcrm status
/tmp/mpcrm --output ndjson echo --text 'report {name}.zip' --count 3 --interval-ms 250
/tmp/mpcrm shutdown
```

A successful detached start reports the PID and log path after a status response from that child. Online status includes state, PID, protocol version and uptime. NDJSON also includes the instance ID. With no listener, the CLI checks the instance lock locally. A free or absent lock yields `Server is not running` (exit 0, NDJSON state `stopped`). A held lock yields `Server is running, control interface unavailable` (state `unavailable`). Permission, protocol and mid-stream errors are reported as failures.

`shutdown` prints `Waiting for active commands` while the server cancels and drains active requests. The client waits for the terminal reply, whose final line is `Shutting down`. The server then closes the control interface. A repeated request shares the original ten-second shutdown deadline. Disconnecting the client leaves shutdown running. The foreground console and detached log also receive shutdown progress.

Use the global `--runtime-dir DIR` **before the command** on every call to address a separate instance. The default directory is `$XDG_RUNTIME_DIR/mpcrm`, falling back to `mpcrm-<uid>` under the temporary directory. The instance directory belongs to the caller and has mode `0700`. It holds `control.sock`, a persistent `daemon.lock`, and, for detached launches, the append-only `app.log`. Files and socket have mode `0600`.

CLI exit codes are 0 for success, 2 for invalid arguments and 1 for transport and protocol errors. A handler can choose an exit code from 1 through 255 with `End`. A remote CLI interrupted by SIGINT or SIGTERM exits with 130 or 143 respectively. A foreground application that drains successfully exits with 0. Operational diagnostics go to stderr. Machine output on stdout consists of one complete JSON object per line. An interrupted or truncated stream can contain partial results.

## Typed commands and service output

[main.go](cmd/main.go) calls [app.Run](internal/app/app.go). App creates one [CLI](internal/cli/cli.go) and checks `console.Current` before initializing server-only services. A `*cli.Client` runs the console invocation and returns immediately. Foreground `start` selects `*cli.Server`. For `start -d`, the parent is a client and the re-executed child is the server.

To follow `mpcrm echo -t Hello -n 2`, start with the two lines that connect its declaration to execution. They run in different places.

| Where | Code | Purpose |
| --- | --- | --- |
| [commands.go](internal/cli/commands.go) | `r.register(EchoCommand)` | Makes the Go declaration available by the name `echo` for parsing, validation and help. |
| [Server.subscribe](internal/cli/server.go) | `s.cli.Subscribe(EchoCommand, s.echo)` | Installs the method that this server will call. Its argument must be `EchoArgs`. |

1. [cli.go](internal/cli/cli.go) selects the client. [Client.run](internal/cli/client.go) sends the command and normalized flags over the Unix socket.
2. On the running server, the [HTTP endpoint](internal/cli/server_http.go) validates the request. The [dispatcher](internal/cli/dispatcher.go) finds the subscriber for `echo`.
3. The subscriber in [echo.go](internal/cli/echo.go) receives `EchoArgs`. It emits one frame per item and ends the response with a summary.
4. [response.go](internal/cli/response.go) routes the output to the calling client and the server log. The client prints each frame as it arrives and returns on the terminal frame. Other requests continue independently.

For a new remote command, declare its inputs and help in Go alongside [the built-in declarations](internal/cli/builtins.go), then add its declaration to `newCommands`. The service that owns the work subscribes its handler during server initialization. Pass the command context into any service that produces output. For example, a service with a `console *cli.CLI` field can implement its handler body like this:

```go
if err := s.console.Response(ctx, "Import complete"); err != nil {
    return err
}
return s.console.End(ctx, 0)
```

`Response` writes one progress line. `End` writes the terminal result with the chosen process exit code. Return after calling `End`. A returned error also terminates the request. The server continues listening after ordinary commands. Only an explicit shutdown request or a termination signal starts server shutdown. The Go registry supplies inputs, help text, examples and the help command itself. Run `mpcrm help help` to see its usage. Each handler owns its output. JSON is used only on the wire and for machine-readable output.

## Wire format and upgrades

The client sends one JSON request to `POST /command` on a Unix socket. In protocol version 2 the service supplies each message and its optional structured data. For example, `mpcrm --output ndjson echo -t Hello -n 1` yields frames like these:

```jsonl
{"type":"event","event":"item","message":"Hello","data":{"index":1,"text":"Hello"}}
{"type":"result","ok":true,"message":"Items sent: 1","data":{"count":1}}
```

A failed terminal frame contains `ok: false` and an `error` object with a code and message. A connection loss before the terminal frame indicates incomplete output. Rebuild the binary after changing a command declaration. When upgrading from v1, stop the old daemon with its matching binary, then start the v2 binary. A version mismatch produces `PROTOCOL_MISMATCH`.

## Verify

```sh
gofmt -l .
go vet ./...
go test ./...
go test -race ./...
go test -v -count=1 ./cmd -run 'TestDetachedLifecycleAndClientSignals|TestForegroundSignalDrainsProcess'
```

The Linux process scenarios use isolated private directories and real Unix sockets. They launch a foreground application and competing detached launchers, interrupt streaming clients, verify instance identity and observe process exit after shutdown.
