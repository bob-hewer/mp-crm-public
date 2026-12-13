package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime/debug"
	"strings"

	"github.com/spf13/cobra"
)

// Set by the release build so offline CLI and image versions agree.
var buildVersion string

// RunClient builds lightweight commands. Only start enters the process lifecycle.
func RunClient(ctx context.Context, args []string, out, diag io.Writer, build func(func(*cobra.Command) error) []*cobra.Command, start func(context.Context, string, bool) error) error {
	root := commandRoot(args, out, diag)
	root.Version = "dev"
	if buildVersion != "" {
		root.Version = buildVersion
	} else if info, ok := debug.ReadBuildInfo(); ok && info.Main.Version != "" && info.Main.Version != "(devel)" {
		root.Version = info.Main.Version
	}
	var runtimeDir, mode string
	root.PersistentFlags().StringVar(&runtimeDir, "runtime-dir", "", "Directory for the control socket and instance lock")
	root.PersistentFlags().StringVar(&mode, "output", "text", "Remote command output format (text or ndjson)")

	socket := func() (string, error) {
		if root.PersistentFlags().Changed("runtime-dir") && !filepath.IsAbs(runtimeDir) {
			return "", UsageError(errors.New("--runtime-dir requires an absolute path"))
		}
		if mode != "text" && mode != "ndjson" {
			return "", UsageError(fmt.Errorf("unknown output format %q", mode))
		}
		return ResolveSocket(runtimeDir)
	}
	var detach bool
	launch := &cobra.Command{Use: "start", Short: "Start the application", Example: "  mpcrm start\n  mpcrm start -d", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, args []string) error {
		if mode != "text" {
			return UsageError(errors.New("start requires text output"))
		}
		path, err := socket()
		if err != nil {
			return err
		}
		return start(cmd.Context(), path, detach)
	}}
	launch.Flags().BoolVarP(&detach, "detach", "d", false, "Run in the background and wait for the control socket to respond")
	version := &cobra.Command{Use: "version", Short: "Print the application version", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, args []string) error {
		_, err := fmt.Fprintf(cmd.OutOrStdout(), "%s version %s\n", root.Name(), root.Version)
		return err
	}}
	root.AddCommand(launch, version)

	forward := func(cmd *cobra.Command) error {
		path, err := socket()
		if err != nil {
			return err
		}
		argv, err := forwardArgs(args, cmd)
		if err != nil {
			return err
		}
		cwd, err := os.Getwd()
		if err != nil {
			return err
		}
		render := Render(out, diag, mode)
		err = NewClient(path).Call(cmd.Context(), Request{Version: Version, Args: argv, Cwd: cwd}, render)
		if !IsOffline(err) || cmd.Context().Err() != nil {
			return err
		}
		if cmd.Parent() == root && cmd.Name() == "status" {
			return offlineStatus(path, render)
		}
		return fmt.Errorf("application is unavailable; run mpcrm start or mpcrm start -d: %w", err)
	}
	if err := addModules(root, build(forward)); err != nil {
		return err
	}
	// Cobra shows help for a non-runnable group even with an unknown child.
	// A group alone requests help, an unknown subcommand is an input error.
	visitCommands(root, func(cmd *cobra.Command) {
		if !cmd.Runnable() && cmd.HasSubCommands() {
			if cmd.Args == nil {
				cmd.Args = cobra.NoArgs
			}
			cmd.RunE = func(cmd *cobra.Command, args []string) error { return cmd.Help() }
		}
	})
	root.InitDefaultHelpCmd()
	help, _, _ := root.Find([]string{"help"})
	help.Args = func(_ *cobra.Command, args []string) error {
		_, remaining, err := root.Find(args)
		if err != nil {
			return err
		}
		if len(remaining) != 0 {
			return fmt.Errorf("unknown help topic %q", strings.Join(args, " "))
		}
		return nil
	}
	return execute(ctx, root)
}

func offlineStatus(socket string, render func(Frame) error) error {
	active, err := InstanceActive(socket)
	if err != nil {
		return err
	}
	message, state := "Server is not running", "stopped"
	if active {
		message, state = "Server is running, control interface unavailable", "unavailable"
	}
	if err := render(Frame{Type: "output", Stream: "stdout", Text: message + "\n"}); err != nil {
		return err
	}
	return render(Frame{Type: "result", Data: map[string]any{"applicationState": state}})
}
