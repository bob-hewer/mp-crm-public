package redis

import (
	"errors"
	"fmt"

	"github.com/spf13/cobra"
	"mpcrm/internal/cli"
)

type Actions struct {
	status func(*cobra.Command) error
}

func ClientCommands(forward func(*cobra.Command) error) Actions { return Actions{status: forward} }

func (a Actions) Commands() *cobra.Command {
	group := &cobra.Command{Use: "redis", Short: "Redis commands"}
	group.AddCommand(&cobra.Command{Use: "status", Short: "Check the Redis connection", Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error { return a.status(cmd) },
	})
	return group
}

func (s *Service) Commands() *cobra.Command {
	return (Actions{status: s.status}).Commands()
}

func (s *Service) status(cmd *cobra.Command) error {
	if err := s.ping(cmd.Context()); err != nil {
		return CommandFailure(err)
	}
	if _, err := fmt.Fprintln(cmd.OutOrStdout(), "Redis is connected."); err != nil {
		return err
	}
	return cli.SetResult(cmd.Context(), map[string]bool{"connected": true})
}

// CommandFailure maps service availability to the operator command protocol.
func CommandFailure(err error) error {
	if errors.Is(err, ErrUnavailable) {
		return &cli.CommandError{Code: "REDIS_UNAVAILABLE", Message: "Redis is unavailable.", ExitCode: 1}
	}
	return err
}
