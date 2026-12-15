package cli

import (
	"bytes"
	"context"
	"errors"
	"io"
	"slices"
	"strings"
	"testing"

	"github.com/spf13/cobra"
)

func sampleCommands(run func(*cobra.Command) error) []*cobra.Command {
	group := &cobra.Command{Use: "sample", Short: "Exercise forwarding"}
	cmd := &cobra.Command{Use: "show [values...]", Short: "Show the supplied values", Example: "mpcrm sample show -t sample", RunE: func(c *cobra.Command, args []string) error { return run(c) }}
	cmd.Flags().StringSliceP("tag", "t", nil, "item tags")
	cmd.Flags().BoolP("quiet", "q", false, "suppress messages")
	group.AddCommand(cmd)
	return []*cobra.Command{group}
}
func TestForwardingPreservesArgv(t *testing.T) {
	argv := []string{"--output", "ndjson", "sample", "show", "--tag", "--output", "-qt", "--runtime-dir", "--tag=привет", "--runtime-dir=/tmp/test", "--", "--output", "text", "a b", ""}
	want := []string{"sample", "show", "--tag", "--output", "-qt", "--runtime-dir", "--tag=привет", "--", "--output", "text", "a b", ""}
	var got []string
	root := &cobra.Command{Use: "test"}
	root.PersistentFlags().String("runtime-dir", "", "")
	root.PersistentFlags().String("output", "text", "")
	root.AddCommand(sampleCommands(func(c *cobra.Command) error {
		var err error
		got, err = forwardArgs(argv, c)
		return err
	})...)
	root.SetArgs(argv)
	if err := root.Execute(); err != nil || !slices.Equal(got, want) {
		t.Fatalf("got %q, want %q: %v", got, want, err)
	}
}
func TestRemoteTreeRejectsLocalRequests(t *testing.T) {
	for _, args := range [][]string{nil, {"help"}, {"completion", "bash"}, {"version"}, {"--version"}, {"__complete", "sample", ""}, {"__completeNoDesc", ""}, {"start", "-d"}, {"sample"}, {"sample", "unknown"}, {"sample", "show", "--runtime-dir", "/tmp/x"}, {"sample", "show", "--output=text"}, {"sample", "show", "--help"}, {"sample", "show", "--help=false"}, {"sample", "show", "-qh"}} {
		called := false
		var out bytes.Buffer
		err := RunRemote(t.Context(), args, &out, io.Discard, sampleCommands(func(c *cobra.Command) error { called = true; return nil }))
		if err == nil || ExitCode(err) != 2 || called || out.Len() != 0 {
			t.Errorf("%q: called=%v output=%q error=%v", args, called, out.String(), err)
		}
	}
}
func TestRemoteTreeUsesServiceHooksAndArguments(t *testing.T) {
	var count int
	run := func(c *cobra.Command) error {
		count++
		if !slices.Equal(c.Flags().Args(), []string{"-h", "--runtime-dir"}) {
			t.Fatalf("positional flags changed: %q", c.Flags().Args())
		}
		return nil
	}
	modules := sampleCommands(run)
	sentinel := errors.New("closing service stream failed")
	modules[0].PersistentPostRunE = func(*cobra.Command, []string) error { return sentinel }
	err := RunRemote(t.Context(), []string{"sample", "show", "--tag", "--help", "--", "-h", "--runtime-dir"}, io.Discard, io.Discard, modules)
	if !errors.Is(err, sentinel) || count != 1 || ExitCode(err) != 1 {
		t.Fatalf("executions %d, error %v", count, err)
	}
}
func TestLocalMetadataCommandsDoNotResolveSocket(t *testing.T) {
	tests := []struct {
		args     []string
		contains string
	}{{nil, "Available Commands"}, {[]string{"help", "sample", "show"}, "item tags"}, {[]string{"sample", "--help"}, "Show the supplied values"}, {[]string{"--version"}, "version"}, {[]string{"completion", "bash"}, "bash"}}
	for _, tt := range tests {
		var out bytes.Buffer
		err := RunClient(t.Context(), append([]string{"--runtime-dir", "relative"}, tt.args...), &out, io.Discard, sampleCommands, func(context.Context, string, bool) error { t.Fatal("unexpected startup"); return nil })
		if err != nil || !strings.Contains(out.String(), tt.contains) {
			t.Errorf("%q: got %q: %v", tt.args, out.String(), err)
		}
	}
}

func TestPreHookFailureKeepsItsCause(t *testing.T) {
	for _, persistent := range []bool{false, true} {
		modules := sampleCommands(func(*cobra.Command) error { t.Fatal("action after failed pre-hook"); return nil })
		leaf := modules[0].Commands()[0]
		sentinel := errors.New("service preparation failed")
		hook := func(*cobra.Command, []string) error { return sentinel }
		if persistent {
			modules[0].PersistentPreRunE = hook
		} else {
			leaf.PreRunE = hook
		}
		err := RunRemote(t.Context(), []string{"sample", "show"}, io.Discard, io.Discard, modules)
		if ExitCode(err) != 1 || !errors.Is(err, sentinel) {
			t.Errorf("persistent=%t: %v", persistent, err)
		}
	}
	modules := sampleCommands(func(*cobra.Command) error { t.Fatal("missing required tag"); return nil })
	modules[0].PersistentPreRunE = func(*cobra.Command, []string) error { return nil }
	if err := modules[0].Commands()[0].MarkFlagRequired("tag"); err != nil {
		t.Fatal(err)
	}
	if err := RunRemote(t.Context(), []string{"sample", "show"}, io.Discard, io.Discard, modules); ExitCode(err) != 2 {
		t.Fatalf("missing required flag after successful pre-hook: %v", err)
	}
}

func TestModuleCommandNamesAndFlagsCannotShadowLocalControls(t *testing.T) {
	for _, change := range []func(*cobra.Command){
		func(c *cobra.Command) { c.Aliases = []string{"start"} },
		func(c *cobra.Command) { c.AddCommand(&cobra.Command{Use: "other", Aliases: []string{"show"}}) },
		func(c *cobra.Command) { c.PersistentFlags().String("output", "text", "") },
		func(c *cobra.Command) { c.Flags().BoolP("hidden", "h", false, "") },
	} {
		modules := sampleCommands(func(*cobra.Command) error { return nil })
		change(modules[0])
		if err := addModules(&cobra.Command{Use: "mpcrm"}, modules); err == nil {
			t.Fatal("accepted a conflicting command declaration")
		}
	}
}

func TestClientAndServerUseTheSameFlagDeclaration(t *testing.T) {
	for _, spec := range []struct{ name, initial string }{{"label", "first"}, {"title", "second"}} {
		var received string
		build := func(run func(*cobra.Command) error) []*cobra.Command {
			var value string
			cmd := &cobra.Command{Use: "print", Args: cobra.NoArgs, RunE: func(c *cobra.Command, args []string) error {
				received = value
				return run(c)
			}}
			cmd.Flags().StringVar(&value, spec.name, spec.initial, "Text to print")
			return []*cobra.Command{cmd}
		}
		var help bytes.Buffer
		err := RunClient(t.Context(), []string{"help", "print"}, &help, io.Discard, build, nil)
		if err != nil || !strings.Contains(help.String(), "--"+spec.name) || !strings.Contains(help.String(), spec.initial) {
			t.Fatalf("help: %s %v", help.String(), err)
		}
		for _, value := range []string{"", "literal --output"} {
			argv := []string{"print"}
			want := spec.initial
			if value != "" {
				argv = append(argv, "--"+spec.name, value)
				want = value
			}
			err := RunRemote(t.Context(), argv, io.Discard, io.Discard, build(func(*cobra.Command) error { return nil }))
			if err != nil || received != want {
				t.Errorf("%q: received %q: %v", argv, received, err)
			}
		}
	}
}

func TestUnknownHelpTargetsAndGroupCommandsFailLocally(t *testing.T) {
	for _, args := range [][]string{{"help", "missing"}, {"help", "sample", "missing"}, {"sample", "missing"}, {"sample", "show", "--missing"}} {
		var output bytes.Buffer
		err := RunClient(t.Context(), args, &output, io.Discard, sampleCommands, nil)
		if ExitCode(err) != 2 || output.Len() != 0 {
			t.Errorf("%q: got %q and %v", args, output.String(), err)
		}
	}
}

func TestPreviewVersion(t *testing.T) {
	previous := buildVersion
	buildVersion = "preview-123abc"
	t.Cleanup(func() { buildVersion = previous })
	for _, args := range [][]string{{"version"}, {"--version"}} {
		var out bytes.Buffer
		if err := RunClient(t.Context(), args, &out, io.Discard, sampleCommands, nil); err != nil || strings.TrimSpace(out.String()) != "mpcrm version preview-123abc" {
			t.Fatal(args, out.String(), err)
		}
	}
}
