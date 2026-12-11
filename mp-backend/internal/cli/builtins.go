package cli

func globalFlags() map[string]Field {
	return map[string]Field{
		"runtimeDir": {
			Type: "string",
			CLI:  &FlagSpec{Flags: []string{"--runtime-dir"}, Metavar: "DIR", Description: "Directory for the control socket and instance lock"},
		},
		"output": {
			Type: "string", Default: "text", Enum: []any{"text", "ndjson"},
			CLI: &FlagSpec{Flags: []string{"--output"}, Metavar: "MODE", Description: "Output format for remote commands"},
		},
	}
}

var helpCommand = NewCommand[struct{}]("help", CommandSpec{
	Execution:    "local",
	OperandUsage: "[COMMAND]",
	Summary:      "Show help",
	Description:  "List commands and global flags, or show the flags and examples for a specific command.",
	Examples: []Example{
		{Argv: []string{"help"}, Description: "List available commands"},
		{Argv: []string{"help", "echo"}, Description: "Show the options and examples for echo"},
	},
}, nil)

var start = NewCommand[struct{}]("start", CommandSpec{
	Execution:   "local",
	Summary:     "Start the application",
	Description: "Run the application in the foreground with console logs. Use detached mode to run it in the background and wait for the control socket to accept commands.",
	Params: map[string]Field{
		"detach": {
			Type: "boolean", Default: false,
			CLI: &FlagSpec{Flags: []string{"--detach", "-d"}, Description: "Run in the background and wait for readiness"},
		},
	},
	Examples: []Example{
		{Argv: []string{"start"}, Description: "Run in the foreground"},
		{Argv: []string{"start", "-d"}, Description: "Run in the background"},
	},
}, nil)

var Status = NewCommand("status", CommandSpec{
	Execution:           "remote",
	AllowDuringShutdown: true,
	Summary:             "Show application status",
	Description:         "Show a snapshot of the application. If the application is offline, report that the server is not running.",
	Examples:            []Example{{Argv: []string{"status"}, Description: "Read the current status"}},
}, noFlags[StatusArgs])

var Shutdown = NewCommand("shutdown", CommandSpec{
	Execution:           "remote",
	AllowDuringShutdown: true,
	Summary:             "Shut down the application",
	Description:         "Wait for active commands to finish and report when the application is shutting down.",
	Examples:            []Example{{Argv: []string{"shutdown"}, Description: "Request an orderly shutdown"}},
}, noFlags[ShutdownArgs])

var EchoCommand = NewCommand("echo", CommandSpec{
	Execution:   "remote",
	Summary:     "Stream text items",
	Description: "Send the supplied text unchanged in each item. The interval applies between items. Disconnecting cancels the rest of the stream.",
	Params: map[string]Field{
		"text": {
			Type: "string", Required: true,
			CLI: &FlagSpec{Flags: []string{"--text", "-t"}, Metavar: "TEXT", Description: "Text to send in each item"},
		},
		"count": {
			Type: "integer", Default: int64(3), Min: new(int64(1)), Max: new(int64(10000)),
			CLI: &FlagSpec{Flags: []string{"--count", "-n"}, Metavar: "N", Description: "Number of items"},
		},
		"intervalMs": {
			Type: "integer", Default: int64(100), Min: new(int64(0)), Max: new(int64(5000)),
			CLI: &FlagSpec{Flags: []string{"--interval-ms"}, Metavar: "MS", Description: "Delay between items in milliseconds"},
		},
	},
	Examples: []Example{
		{Argv: []string{"echo", "--text", "Hello, world", "--count", "3"}, Description: "Stream three items"},
		{Argv: []string{"--output", "ndjson", "echo", "--text", `C:\tmp\archive "demo" {name}.zip`}, Description: "Stream a quoted path as NDJSON"},
	},
}, echoArgs)
