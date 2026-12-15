package app

import (
	"context"
	"errors"
	"fmt"

	"github.com/spf13/cobra"

	"mpcrm/internal/cli"
	"mpcrm/internal/core/jobs"
)

// The private operator socket exposes aggregate counters only. Settings
// mutations go through the browser's published administration ACL instead.
type jobsOperator struct {
	queues interface {
		Statistics(context.Context) ([]jobs.Stats, error)
	}
	forward func(*cobra.Command) error
}

func (op jobsOperator) Commands() *cobra.Command {
	group := &cobra.Command{Use: "jobs", Short: "Inspect background job queues"}
	group.AddCommand(&cobra.Command{Use: "status [group]", Short: "Show job counts and oldest queued age by group", Args: cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if op.forward != nil {
				return op.forward(cmd)
			}
			all, err := op.queues.Statistics(cmd.Context())
			if err != nil {
				return errors.New("job statistics unavailable")
			}
			if len(args) == 1 {
				found := false
				for _, g := range all {
					if g.Group == args[0] {
						all = []jobs.Stats{g}
						found = true
						break
					}
				}
				if !found {
					return errors.New("unknown job group")
				}
			}
			for _, g := range all {
				if _, err := fmt.Fprintf(cmd.OutOrStdout(), "%s  queued=%d  running=%d  succeeded=%d  failed=%d  canceled=%d  oldest=%ds\n", g.Group, g.Queued, g.Running, g.Succeeded, g.Failed, g.Canceled, g.OldestAgeSeconds); err != nil {
					return err
				}
			}
			return cli.SetResult(cmd.Context(), map[string]any{"groups": all})
		}})
	return group
}
