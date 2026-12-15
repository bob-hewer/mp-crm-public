package diagnostic

import (
	"github.com/spf13/cobra"
	"testing"
)

func TestEchoCommandUsesFreshOptionsAndValidatesBeforeAction(t *testing.T) {
	var calls []EchoOptions
	actions := Actions{Echo: func(_ *cobra.Command, p EchoOptions) error { calls = append(calls, p); return nil }}
	run := func(args ...string) error {
		cmd := actions.Commands()
		cmd.SetArgs(args)
		cmd.SilenceUsage = true
		cmd.SilenceErrors = true
		return cmd.Execute()
	}
	if err := run("-t", "--flag", "-n", "1", "--interval-ms", "0"); err != nil {
		t.Fatal(err)
	}
	if err := run("-t", ""); err != nil {
		t.Fatal(err)
	}
	if len(calls) != 2 || calls[0].Text != "--flag" || calls[0].Count != 1 || calls[1].Count != 3 || calls[1].IntervalMs != 100 {
		t.Fatalf("options: %+v", calls)
	}
	for _, args := range [][]string{{}, {"-t", "x", "--count", "0"}, {"-t", "x", "--interval-ms", "5001"}, {"-t", "x", "extra"}} {
		if err := run(args...); err == nil {
			t.Errorf("accepted %q", args)
		}
	}
	if len(calls) != 2 {
		t.Fatal("invalid input reached action")
	}
}
