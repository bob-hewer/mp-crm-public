package app

import (
	"context"
	"fmt"
	"net/netip"

	"github.com/spf13/cobra"
	"mpcrm/internal/cli"
	"mpcrm/internal/iam"
)

// The private control socket authenticates its OS operator independently of
// the browser. Recovery must remain available when no administrator can log in.
type loginOperator struct {
	reset   func(context.Context, netip.Addr) error
	forward func(*cobra.Command) error
}

func (a loginOperator) Commands() *cobra.Command {
	group := &cobra.Command{Use: "iam", Short: "Manage authentication"}
	group.AddCommand(&cobra.Command{
		Use: "unblock-ip IP", Short: "Clear login restrictions and escalation history for one IP address",
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			ip, err := netip.ParseAddr(args[0])
			addr, ok := iam.LoginAddress(ip)
			if err != nil || !ok {
				return cli.UsageError(fmt.Errorf("expected a single IPv4 or IPv6 address"))
			}
			if a.forward != nil {
				return a.forward(cmd)
			}
			if err := a.reset(cmd.Context(), addr); err != nil {
				return &cli.CommandError{Code: "IAM_RESET_UNAVAILABLE", Message: "Could not reset login restrictions.", ExitCode: 1}
			}
			if _, err := fmt.Fprintf(cmd.OutOrStdout(), "Cleared login restrictions for %s.\n", addr); err != nil {
				return err
			}
			return cli.SetResult(cmd.Context(), map[string]string{"ip": addr.String()})
		},
	})
	return group
}
