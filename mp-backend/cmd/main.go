package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"

	"mpcrm/internal/app"
	"mpcrm/internal/cli"
	"mpcrm/internal/control"
	"mpcrm/internal/protocol"
	"mpcrm/resources"
)

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

type interruption struct{ signal os.Signal }

func (i interruption) Error() string { return i.signal.String() }

func run(args []string, out, diagnostics io.Writer) int {
	catalog, err := protocol.Load(resources.Protocol())
	if err != nil {
		fmt.Fprintln(diagnostics, err)
		return 1
	}
	local := map[string]localHandler{"start": start}
	if err := checkLocal(catalog, local); err != nil {
		fmt.Fprintln(diagnostics, err)
		return 1
	}

	in, err := cli.Parse(catalog, args)
	if err != nil {
		fmt.Fprintf(diagnostics, "%v\nRun '%s help' for usage.\n", err, catalog.CLI().Name)
		return 2
	}
	if in.Help {
		if _, err := io.WriteString(out, cli.Help(catalog, in.Command)); err != nil {
			fmt.Fprintln(diagnostics, err)
			return 1
		}
		return 0
	}

	var override string
	if _, ok := in.Globals["runtimeDir"]; ok {
		override, err = protocol.Value[string](in.Globals, "runtimeDir")
		if err != nil {
			fmt.Fprintln(diagnostics, err)
			return 1
		}
	}
	socket, err := app.ResolveSocket(override)
	if err != nil {
		fmt.Fprintln(diagnostics, err)
		return 1
	}

	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(signals)
	go func() {
		select {
		case sig := <-signals:
			cancel(interruption{sig})
		case <-ctx.Done():
		}
	}()

	if handler, ok := local[in.Command]; ok {
		err = handler(ctx, catalog, socket, in.Params, out, diagnostics)
	} else {
		cmd, _ := catalog.Command(in.Command)
		var mode string
		mode, err = protocol.Value[string](in.Globals, "output")
		if err == nil {
			err = control.NewClient(socket, catalog).Call(ctx, in.Command, in.Params, cli.Render(out, mode, cmd))
		}
	}
	if err == nil {
		return 0
	}
	fmt.Fprintln(diagnostics, err)
	if errors.Is(err, app.ErrAlreadyRunning) && os.Getenv("MPCRM_DETACHED_START") == "1" {
		return app.ChildCollisionExit
	}
	// Foreground start reports the outcome of draining the application,
	// even when a signal initiated it. Remote clients report their signal.
	if in.Command == "start" && in.Params["detach"] == false {
		return 1
	}
	if sig, ok := context.Cause(ctx).(interruption); ok {
		if sig.signal == syscall.SIGTERM {
			return 143
		}
		return 130
	}
	return 1
}

type localHandler func(context.Context, *protocol.Catalog, string, map[string]any, io.Writer, io.Writer) error

func checkLocal(c *protocol.Catalog, local map[string]localHandler) error {
	for _, name := range c.Names() {
		cmd, _ := c.Command(name)
		if cmd.Execution == "local" && local[name] == nil {
			return fmt.Errorf("missing local handler for %q", name)
		}
	}
	for name := range local {
		cmd, ok := c.Command(name)
		if !ok || cmd.Execution != "local" {
			return fmt.Errorf("local handler %q requires a local catalog entry", name)
		}
	}
	return nil
}

func start(ctx context.Context, c *protocol.Catalog, socket string, params map[string]any, out, logs io.Writer) error {
	detach, err := protocol.Value[bool](params, "detach")
	if err != nil {
		return err
	}
	if !detach {
		return app.Run(ctx, c, socket, logs)
	}
	ready, err := app.Detach(ctx, c, socket)
	if err == nil {
		_, err = fmt.Fprintln(out, ready)
	}
	return err
}
