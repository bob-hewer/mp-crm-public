// Package launcher wires a CLI invocation to the local application or its control socket.
package launcher

import (
	"fmt"
	"io"

	"mpcrm/internal/app"
	"mpcrm/internal/cli"
	"mpcrm/resources"
)

// Run executes one invocation and returns its process exit code.
func Run(args []string, out, diagnostics io.Writer) int {
	code, err := execute(args, out, diagnostics)
	if err != nil {
		fmt.Fprintln(diagnostics, err)
	}
	return code
}

func execute(args []string, out, diagnostics io.Writer) (int, error) {
	catalog, err := cli.Load(resources.Protocol())
	if err != nil {
		return 1, err
	}
	if err := checkLocal(catalog, localCommands); err != nil {
		return 1, err
	}

	in, err := cli.Parse(catalog, args)
	if err != nil {
		return 2, fmt.Errorf("%w\nRun '%s help' for usage.", err, catalog.CLI().Name)
	}
	if in.Help {
		if _, err := io.WriteString(out, cli.Help(catalog, in.Command)); err != nil {
			return 1, err
		}
		return 0, nil
	}

	var override string
	if _, ok := in.Globals["runtimeDir"]; ok {
		override, err = cli.Value[string](in.Globals, "runtimeDir")
		if err != nil {
			return 1, err
		}
	}
	socket, err := app.ResolveSocket(override)
	if err != nil {
		return 1, err
	}

	ctx, stop := commandContext()
	defer stop()
	if handler, ok := localCommands[in.Command]; ok {
		return handler(ctx, catalog, socket, in.Params, out, diagnostics)
	}
	err = in.Call(ctx, catalog, socket, out)
	if in.Command == "status" && cli.IsOffline(err) && ctx.Err() == nil {
		active, probeErr := app.InstanceActive(socket)
		if probeErr != nil {
			return 1, probeErr
		}
		err = in.LocalStatus(out, active)
	}
	return clientExitCode(ctx, err), err
}
