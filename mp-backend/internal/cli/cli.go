// Package cli builds the local command line and executes one remote Cobra tree per request.
package cli

import (
	"context"
	"errors"
	"fmt"
	"io"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"
)

// UsageError marks input checks performed by a service adapter inside RunE.
// Cobra's own argument and flag errors are classified by execute.
func UsageError(err error) error {
	if err == nil {
		return nil
	}
	return &CommandError{Code: "INVALID_USAGE", Message: err.Error(), ExitCode: 2}
}

func commandRoot(args []string, out, diag io.Writer) *cobra.Command {
	root := &cobra.Command{Use: "mpcrm", Short: "Manage the MP CRM application", SilenceErrors: true, SilenceUsage: true}
	root.SetArgs(append([]string{}, args...)) // A nil slice makes Cobra read the process arguments.
	root.SetOut(out)
	root.SetErr(diag)
	return root
}

// RunRemote accepts fresh module commands already bound to the server's live
// services. Client-only help, bootstrap and shell-completion paths are excluded.
func RunRemote(ctx context.Context, args []string, out, diag io.Writer, modules []*cobra.Command) error {
	root := commandRoot(args, out, diag)
	root.CompletionOptions.DisableDefaultCmd = true
	if err := addModules(root, modules); err != nil {
		return err
	}
	// Look up an actual service operation before Execute installs Cobra's
	// implicit help and completion commands. A bare group is local help.
	target, _, err := root.Find(args)
	if err != nil {
		return UsageError(err)
	}
	if target == root || !target.Runnable() {
		return UsageError(errors.New("expected a remote service command"))
	}
	askedForHelp := false
	target.SetHelpFunc(func(*cobra.Command, []string) { askedForHelp = true })
	checkArgs := target.Args
	target.Args = func(cmd *cobra.Command, values []string) error {
		if cmd.Flags().Changed("help") {
			return errors.New("help is available only in the local CLI")
		}
		if checkArgs != nil {
			return checkArgs(cmd, values)
		}
		return nil
	}
	err = execute(ctx, root)
	if askedForHelp {
		return UsageError(errors.New("help is available only in the local CLI"))
	}
	return err
}

func addModules(root *cobra.Command, modules []*cobra.Command) error {
	// These local names exist even when the RPC root omits their implementations.
	names := map[string]bool{"start": true, "help": true, "completion": true, "version": true, cobra.ShellCompRequestCmd: true, cobra.ShellCompNoDescRequestCmd: true}
	for _, module := range modules {
		if err := checkModule(module, names); err != nil {
			return err
		}
		root.AddCommand(module)
	}
	return nil
}

func checkModule(cmd *cobra.Command, siblings map[string]bool) error {
	if cmd == nil {
		return errors.New("nil service command")
	}
	for _, name := range append([]string{cmd.Name()}, cmd.Aliases...) {
		if name == "" || siblings[name] {
			return fmt.Errorf("invalid or conflicting command name %q", name)
		}
		siblings[name] = true
	}
	for _, flags := range []*pflag.FlagSet{cmd.Flags(), cmd.PersistentFlags()} {
		for _, name := range []string{"runtime-dir", "output", "help", "version"} {
			if flags.Lookup(name) != nil {
				return fmt.Errorf("service command %q declares reserved flag --%s", cmd.CommandPath(), name)
			}
		}
		if flags.ShorthandLookup("h") != nil {
			return fmt.Errorf("service command %q declares reserved flag -h", cmd.CommandPath())
		}
	}
	children := make(map[string]bool)
	for _, child := range cmd.Commands() {
		if err := checkModule(child, children); err != nil {
			return err
		}
	}
	return nil
}

func visitCommands(cmd *cobra.Command, visit func(*cobra.Command)) {
	visit(cmd)
	for _, child := range cmd.Commands() {
		visitCommands(child, visit)
	}
}

// Cobra returns ordinary errors both for invalid input and for failed
// actions and hooks. Only errors originating inside a callback belong to the
// operation. A successful pre-hook can still be followed by a missing flag.
func execute(ctx context.Context, root *cobra.Command) error {
	serviceFailed := false
	wrap := func(fn func(*cobra.Command, []string) error) func(*cobra.Command, []string) error {
		if fn == nil {
			return nil
		}
		return func(c *cobra.Command, args []string) error {
			err := fn(c, args)
			if err != nil {
				serviceFailed = true
			}
			return err
		}
	}
	visitCommands(root, func(cmd *cobra.Command) {
		cmd.PreRunE = wrap(cmd.PreRunE)
		cmd.PersistentPreRunE = wrap(cmd.PersistentPreRunE)
		cmd.RunE = wrap(cmd.RunE)
		cmd.PostRunE = wrap(cmd.PostRunE)
		cmd.PersistentPostRunE = wrap(cmd.PersistentPostRunE)
	})
	err := root.ExecuteContext(ctx)
	var domain *CommandError
	if err != nil && !serviceFailed && !errors.As(err, &domain) && ctx.Err() == nil {
		return UsageError(err)
	}
	return err
}
