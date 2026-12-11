package app_test

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/spf13/cobra"
	"mpcrm/internal/app"
	"mpcrm/internal/app/testdata/counter"
	"mpcrm/internal/cli"
)

// Exercise the same public factories as an external service module, with a real
// listener and one service instance shared by independently parsed requests.
func TestModuleOwnsCommandsAndPersistentWork(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	dir, err := os.MkdirTemp("", "mp-module-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	socket := filepath.Join(dir, "control.sock")
	lock, ln, err := cli.ListenPrivate(socket)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	var service counter.Service
	stopped := make(chan struct{})
	a := app.New([]app.CommandProvider{&service}, func(ctx context.Context) error { defer close(stopped); return service.Stop(ctx) })
	exited := make(chan error, 1)
	life, stop := context.WithCancel(ctx)
	defer stop()
	go func() { exited <- a.Serve(life, ln, io.Discard) }()
	defer func() {
		stop()
		select {
		case err := <-exited:
			if err != nil {
				t.Error(err)
			}
		case <-time.After(2 * time.Second):
			t.Error("server did not stop")
		}
	}()
	c := cli.NewClient(socket)
	cwd := t.TempDir()
	req := func(args ...string) cli.Request { return cli.Request{Version: cli.Version, Args: args, Cwd: cwd} }
	expectErr := func(err error, code string) {
		t.Helper()
		var remote *cli.CommandError
		if !errors.As(err, &remote) || remote.Code != code {
			t.Fatalf("want %s, got %v", code, err)
		}
	}
	expectErr(c.Call(ctx, req("counter", "next"), nil), "STOPPED")
	expectErr(c.Call(ctx, req("counter", "start", "--", "--seed α"), nil), "INVALID_SEED")
	if err := os.WriteFile(filepath.Join(cwd, "--seed α"), []byte("40"), 0600); err != nil {
		t.Fatal(err)
	}
	// The failed start can be retried. Exactly one of the simultaneous requests wins.
	results := make(chan error, 2)
	for range 2 {
		go func() { results <- c.Call(ctx, req("counter", "start", "--", "--seed α"), nil) }()
	}
	first, second := <-results, <-results
	if first != nil {
		first, second = second, first
	}
	if first != nil {
		t.Fatal(first)
	}
	expectErr(second, "ALREADY_RUNNING")

	build := func(forward func(*cobra.Command) error) []*cobra.Command {
		actions := counter.Actions{Start: func(c *cobra.Command, _ string) error { return forward(c) }, Next: func(c *cobra.Command, _ []string) error { return forward(c) }}
		return []*cobra.Command{actions.Commands()}
	}
	var out bytes.Buffer
	noStart := func(context.Context, string, bool) error { t.Fatal("client started server"); return nil }
	arg := "a '\" 🦊 \\"
	if err := cli.RunClient(ctx, []string{"counter", "next", "-l", "--runtime-dir", "--runtime-dir", dir, "--label=" + arg}, &out, io.Discard, build, noStart); err != nil {
		t.Fatal(err)
	}
	if got := out.String(); got != "--runtime-dir\n"+arg+"\n41\n" {
		t.Fatalf("argv: %q", got)
	}
	var frames []string
	if err := c.Call(ctx, req("counter", "next"), func(f cli.Frame) error { frames = append(frames, f.Type+" "+f.Text); return nil }); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(frames, []string{"output 42\n", "result "}) {
		t.Fatalf("options leaked: %q", frames)
	}
	out.Reset()
	if err := cli.RunClient(ctx, []string{"help", "counter", "next"}, &out, io.Discard, build, noStart); err != nil || !strings.Contains(out.String(), "--label") {
		t.Fatalf("module help: %s %v", out.String(), err)
	}
	if err := c.Call(ctx, req("shutdown"), nil); err != nil {
		t.Fatal(err)
	}
	select {
	case <-stopped:
	default:
		t.Fatal("shutdown returned before service cleanup")
	}
}
