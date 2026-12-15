// Package metadatacmd exposes core metadata use cases through the operator CLI.
package metadatacmd

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/spf13/cobra"
	"mpcrm/internal/cli"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/utils/jsonutil"
)

type catalogActions struct{ status, apply func(*cobra.Command) error }

func (a catalogActions) Commands() *cobra.Command {
	g := &cobra.Command{Use: "metadata", Short: "CRM metadata commands"}
	for _, item := range []struct {
		name, desc string
		run        func(*cobra.Command) error
	}{
		{"status", "Show the active CRM metadata revision", a.status},
		{"apply", "Validate instance definitions and publish compatible schema changes", a.apply},
	} {
		g.AddCommand(&cobra.Command{Use: item.name, Short: item.desc, Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error { return item.run(cmd) }})
	}
	return g
}

// Operator adapts the publication use cases to the private daemon CLI.
type Operator struct{ Publisher *publication.Service }

func (s Operator) Commands() *cobra.Command {
	g := catalogCommands(s.Publisher.Snapshot, s.Publisher.PublishCatalog)
	attachManagerCommands(g, s.viewCommand, s.saveCommand)
	attachPurgeCommand(g, s.purgeCommand)
	return g
}

func catalogCommands(current func() *metadata.Catalog, publish func(context.Context) (*metadata.Catalog, error)) *cobra.Command {
	report := func(cmd *cobra.Command, c *metadata.Catalog) error {
		if c == nil {
			return errors.New("CRM metadata is unavailable")
		}
		if _, err := fmt.Fprintln(cmd.OutOrStdout(), c.Digest()); err != nil {
			return err
		}
		return cli.SetResult(cmd.Context(), map[string]string{"revision": c.Digest()})
	}
	return (catalogActions{
		status: func(cmd *cobra.Command) error {
			return report(cmd, current())
		},
		apply: func(cmd *cobra.Command) error {
			committed, err := publish(cmd.Context())
			if err != nil {
				return fmt.Errorf("publish metadata: %w", err)
			}
			return report(cmd, committed)
		},
	}).Commands()
}
func ClientCommands(forward func(*cobra.Command) error) catalogClientCommands {
	return catalogClientCommands{forward}
}

type catalogClientCommands struct{ forward func(*cobra.Command) error }

func (a catalogClientCommands) Commands() *cobra.Command {
	g := (catalogActions{a.forward, a.forward}).Commands()
	attachManagerCommands(g, a.forward, func(c *cobra.Command, _ []string) error { return a.forward(c) })
	attachPurgeCommand(g, func(c *cobra.Command, _ []string) error { return a.forward(c) })
	return g
}
func attachPurgeCommand(g *cobra.Command, run func(*cobra.Command, []string) error) {
	c := &cobra.Command{Use: "purge <publication> <object> [field] --confirm", Short: "Permanently remove an empty archived schema member and reserve its name", Args: cobra.RangeArgs(2, 3), RunE: run}
	c.Flags().Bool("confirm", false, "Confirm permanent removal of this archive")
	g.AddCommand(c)
}

func (s Operator) purgeCommand(cmd *cobra.Command, args []string) error {
	confirmed, err := cmd.Flags().GetBool("confirm")
	if err != nil || !confirmed {
		return errors.New("metadata purge requires --confirm")
	}
	target := metadata.PurgeTarget{Object: args[1]}
	if len(args) == 3 {
		if args[2] == "" {
			return metadata.ErrInvalidChange
		}
		target.Field = args[2]
	}
	digest, err := s.Publisher.Purge(cmd.Context(), args[0], target, confirmed)
	if err != nil {
		return err
	}
	if _, err := fmt.Fprintln(cmd.OutOrStdout(), digest); err != nil {
		return err
	}
	return cli.SetResult(cmd.Context(), map[string]string{"revision": digest})
}
func attachManagerCommands(g *cobra.Command, view func(*cobra.Command) error, save func(*cobra.Command, []string) error) {
	g.AddCommand(&cobra.Command{Use: "view", Short: "Show the protected object manager catalog", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error { return view(cmd) }},
		&cobra.Command{Use: "save <publication> <object-documents-json>", Short: "Save and publish a set of object definitions", Args: cobra.ExactArgs(2), RunE: save})
}
func (s Operator) viewCommand(cmd *cobra.Command) error {
	view, err := s.Publisher.View(cmd.Context())
	if err != nil {
		return err
	}
	return json.NewEncoder(cmd.OutOrStdout()).Encode(view)
}
func (s Operator) saveCommand(cmd *cobra.Command, args []string) error {
	values, err := jsonutil.ParseObject([]byte(args[1]))
	if err != nil {
		return metadata.ErrInvalidChange
	}
	objects := make(map[string]json.RawMessage, len(values))
	for k, v := range values {
		objects[k], err = json.Marshal(v)
		if err != nil {
			return err
		}
	}
	result, err := s.Publisher.Submit(cmd.Context(), args[0], objects)
	if err != nil {
		return err
	}
	if _, err = fmt.Fprintln(cmd.OutOrStdout(), result); err != nil {
		return err
	}
	return cli.SetResult(cmd.Context(), map[string]string{"revision": result})
}
