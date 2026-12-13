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
	"mpcrm/internal/cli/metadatacmd"
	"mpcrm/internal/core/storage"
	storagecmd "mpcrm/internal/core/storage/command"
	"mpcrm/internal/diagnostic"
	"mpcrm/internal/postgres"
	"mpcrm/internal/redis"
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
		application, err := openApplication(ctx)
		if err != nil {
			return postgres.CommandFailure(redis.CommandFailure(err))
		}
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
	commands := commandTree(forward, forward, []CommandProvider{
		diagnostic.ClientCommands(forward), postgres.ClientCommands(forward), redis.ClientCommands(forward), metadatacmd.ClientCommands(forward), jobsOperator{forward: forward}, storageOperator{forward: forward}, loginOperator{forward: forward},
	})
	return append(commands, operatorCommands(forward)...)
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

// storageOperator binds the core status command to Cobra and the daemon socket.
type storageOperator struct {
	files   *storage.Service
	forward func(*cobra.Command) error
}

func (op storageOperator) Commands() *cobra.Command {
	group := &cobra.Command{Use: "storage", Short: "File storage commands"}
	purposes := storage.Purposes()
	group.AddCommand(&cobra.Command{Use: "status [files|backups|logs]", Short: "Check assigned storage connections and pending copies", ValidArgs: purposes[:],
		Args: func(_ *cobra.Command, args []string) error { return storagecmd.Validate(args) },
		RunE: func(cmd *cobra.Command, args []string) error {
			if op.forward != nil {
				return op.forward(cmd)
			}
			result, err := storagecmd.Status(cmd.Context(), op.files, cmd.OutOrStdout(), args)
			if err != nil {
				return err
			}
			return cli.SetResult(cmd.Context(), result)
		}})
	return group
}
