// Package cli selects the process mode and owns command input, transport and output.
package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
)

// Current represents the role of this process for one invocation.
type Current interface {
	run(context.Context) (int, error)
	response(context.Context, Event) error
	end(context.Context, Reply, int) error
}

type CLI struct {
	Current     Current
	commands    *commands
	console     *log.Logger
	diagnostics io.Writer
}

// New selects the mode before App initializes any server-only services.
// A detached start is a client invocation. Its child re-enters here with foreground arguments.
func New(args []string, out, diagnostics io.Writer) (*CLI, error) {
	registry := newCommands()
	in, err := Parse(registry, args)
	if err != nil {
		return nil, &usageError{fmt.Errorf("%w\nRun '%s help' for usage.", err, registry.CLI().Name)}
	}
	c := &CLI{commands: registry, diagnostics: diagnostics}
	var socket string
	if !in.Help {
		dir, _ := in.Globals["runtimeDir"].(string)
		socket, err = ResolveSocket(dir)
		if err != nil {
			return nil, err
		}
	}
	// Parse has validated and normalized detach to a bool, including its default.
	if !in.Help && in.Command == start.name && in.Params["detach"] == false {
		c.console = log.New(diagnostics, "", log.LstdFlags)
		server := newServerMode(c, socket)
		c.Current = server
		if err := server.subscribe(); err != nil {
			return nil, err
		}
	} else {
		c.Current = newClientMode(in, socket, registry, out)
	}
	return c, nil
}

func (c *CLI) Run() int {
	ctx, stop := commandContext()
	defer stop()
	code, err := c.Current.run(ctx)
	if err != nil {
		fmt.Fprintln(c.diagnostics, err)
	}
	return code
}

type usageError struct{ error }

// ExitCode maps invalid input and command failures to process exit codes.
func ExitCode(err error) int {
	if err == nil {
		return 0
	}
	var usage *usageError
	if errors.As(err, &usage) {
		return 2
	}
	var failure *CommandError
	if errors.As(err, &failure) {
		return failure.ExitCode()
	}
	return 1
}

// Subscribe attaches a service method while the server is being configured.
// The command fixes the argument type at compile time. The adapter converts
// validated wire parameters once, before invoking the typed subscriber.
func (c *CLI) Subscribe[T any](command Command[T], handler Handler[T]) error {
	server, ok := c.Current.(*Server)
	if !ok {
		return errors.New("only the server can subscribe to commands")
	}
	spec, ok := c.commands.entries[command.name]
	if !ok || spec.Execution != "remote" {
		return fmt.Errorf("unknown remote command %q", command.name)
	}
	if spec != command.spec {
		return fmt.Errorf("command %q refers to a different declaration", command.name)
	}
	if command.decode == nil || handler == nil {
		return fmt.Errorf("missing decoder or handler for %q", command.name)
	}
	return server.dispatcher.subscribe(command.name, func(ctx context.Context, params map[string]any) error {
		args, err := command.decode(params)
		if err != nil {
			return err
		}
		return handler(ctx, args)
	})
}
