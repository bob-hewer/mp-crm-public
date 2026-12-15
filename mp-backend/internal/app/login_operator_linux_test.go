package app

import (
	"bytes"
	"context"
	"io"
	"net/netip"
	"path/filepath"
	"testing"
	"time"

	"mpcrm/internal/cli"
)

func TestLoginOperatorUsesPrivateSocket(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "run")
	lock, ln, err := cli.ListenPrivate(filepath.Join(dir, "control.sock"))
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	calls := make(chan netip.Addr, 1)
	service := loginOperator{reset: func(_ context.Context, address netip.Addr) error {
		calls <- address
		return nil
	}}
	a := New([]CommandProvider{service}, func(context.Context) error { return nil })
	ctx, stop := context.WithTimeout(t.Context(), 5*time.Second)
	done := make(chan error, 1)
	go func() { done <- a.Serve(ctx, ln, io.Discard) }()
	defer func() {
		stop()
		if err := <-done; err != nil {
			t.Error(err)
		}
	}()
	var out bytes.Buffer
	run := func(ip string) error {
		return cli.RunClient(ctx, []string{"iam", "unblock-ip", ip, "--runtime-dir", dir}, &out, io.Discard, clientCommands, nil)
	}
	for _, invalid := range []string{"192.0.2.0/24", "fe80::1%eth0", "not-an-ip"} {
		if err := run(invalid); err == nil || cli.ExitCode(err) != 2 {
			t.Fatalf("%q: %v", invalid, err)
		}
	}
	if err := run("::ffff:192.0.2.1"); err != nil {
		t.Fatal(err)
	}
	if got := <-calls; got.String() != "192.0.2.1" || out.String() != "Cleared login restrictions for 192.0.2.1.\n" {
		t.Fatal(got, out.String())
	}
}
