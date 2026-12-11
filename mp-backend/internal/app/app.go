// Package app assembles the processes and long-lived services of MP CRM.
package app

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/spf13/cobra"
	"mpcrm/internal/cli"
	"mpcrm/internal/diagnostic"
)

// CommandProvider builds a fresh command subtree bound to its receiver.
// Flag values belong to the subtree; service state belongs to the provider.
type CommandProvider interface{ Commands() *cobra.Command }

func Run(args []string, out, diagnostics io.Writer) int {
	ctx, stop := cli.CommandContext()
	defer stop()
	var serving bool
	start := func(ctx context.Context, socket string, detach bool) error {
		if detach {
			message, err := cli.Detach(ctx, socket)
			if err != nil {
				return err
			}
			_, err = fmt.Fprintln(out, message)
			return err
		}
		lock, listener, err := cli.ListenPrivate(socket)
		if err != nil {
			return err
		}
		defer lock.Close()
		defer listener.Close()
		// Only the foreground owner constructs server dependencies. Constructors
		// register available operations without starting independent work.
		application := New(commandProviders(nil), nil)
		serving = true
		return application.Serve(ctx, listener, diagnostics)
	}
	err := cli.RunClient(ctx, args, out, diagnostics, clientCommands, start)
	if err == nil {
		return 0
	}
	if serving {
		// Serve logged its own failure within the shutdown budget.
		return 1
	}
	fmt.Fprintln(diagnostics, err)
	if errors.Is(err, cli.ErrAlreadyRunning) && os.Getenv("MPCRM_DETACHED_START") == "1" {
		return cli.ChildCollisionExit
	}
	return cli.ClientExitCode(ctx, err)
}

func clientCommands(forward func(*cobra.Command) error) []*cobra.Command {
	return commandTree(forward, forward, commandProviders(forward))
}

// A client needs only command declarations and a forwarding action. The
// foreground process reaches this same composition point after gaining ownership.
func commandProviders(forward func(*cobra.Command) error) []CommandProvider {
	if forward != nil {
		return []CommandProvider{diagnostic.ClientCommands(forward)}
	}
	return []CommandProvider{diagnostic.Service{}}
}

func commandTree(status, shutdown func(*cobra.Command) error, providers []CommandProvider) []*cobra.Command {
	cmds := []*cobra.Command{
		{Use: statusCommand, Short: "Show application status", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error { return status(cmd) }},
		{Use: shutdownCommand, Short: "Wait for application shutdown", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error { return shutdown(cmd) }},
	}
	for _, p := range providers {
		cmds = append(cmds, p.Commands())
	}
	return cmds
}
