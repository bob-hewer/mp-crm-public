package diagnostic

import (
	"fmt"

	"github.com/spf13/cobra"
	"mpcrm/internal/cli"
)

type Actions struct {
	Echo func(*cobra.Command, EchoOptions) error
}

// ClientCommands binds the same declarations to forwarding without constructing a service.
func ClientCommands(forward func(*cobra.Command) error) Actions {
	return Actions{Echo: func(cmd *cobra.Command, _ EchoOptions) error { return forward(cmd) }}
}

func (a Actions) Commands() *cobra.Command {
	var opts EchoOptions
	cmd := &cobra.Command{
		Use: "echo", Short: "Stream text items", Example: "  mpcrm echo --text 'Hello, world' --count 3",
		Args: func(cmd *cobra.Command, args []string) error {
			if err := cobra.NoArgs(cmd, args); err != nil {
				return err
			}
			if opts.Count < 1 || opts.Count > 10000 {
				return fmt.Errorf("--count must be between 1 and 10000")
			}
			if opts.IntervalMs < 0 || opts.IntervalMs > 5000 {
				return fmt.Errorf("--interval-ms must be between 0 and 5000")
			}
			return nil
		},
		RunE: func(cmd *cobra.Command, _ []string) error { return a.Echo(cmd, opts) },
	}
	cmd.Flags().StringVarP(&opts.Text, "text", "t", "", "Text to send in each item")
	cmd.Flags().IntVarP(&opts.Count, "count", "n", 3, "Number of items (1 to 10000)")
	cmd.Flags().IntVar(&opts.IntervalMs, "interval-ms", 100, "Delay between items in milliseconds (0 to 5000)")
	_ = cmd.MarkFlagRequired("text")
	return cmd
}

func (s Service) Commands() *cobra.Command {
	return (Actions{Echo: func(cmd *cobra.Command, opts EchoOptions) error {
		ctx := cmd.Context()
		if err := s.Echo(ctx, opts, func(i int, text string) error {
			return cli.Item(ctx, text, map[string]any{"index": i, "text": text})
		}); err != nil {
			return err
		}
		if _, err := fmt.Fprintf(cmd.OutOrStdout(), "Items sent: %d\n", opts.Count); err != nil {
			return err
		}
		return cli.SetResult(ctx, map[string]int{"count": opts.Count})
	}}).Commands()
}
