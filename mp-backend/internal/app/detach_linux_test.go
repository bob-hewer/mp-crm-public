package app

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"mpcrm/internal/cli"
	"mpcrm/internal/protocol"
	"mpcrm/resources"
)

func TestChildArgumentsSelectForegroundWhenCatalogDefaultsChange(t *testing.T) {
	raw := bytes.Replace(resources.Protocol(), []byte(`"default": false`), []byte(`"default": true`), 1)
	raw = bytes.ReplaceAll(raw, []byte(`"--detach"`), []byte(`"--background"`))
	raw = bytes.Replace(raw, []byte(`"default": "text"`), []byte(`"default": "ndjson"`), 1)
	c, err := protocol.Load(raw)
	if err != nil {
		t.Fatal(err)
	}
	// The service only becomes ready if re-execution parses as foreground start.
	args, err := foregroundArgs(c, "/tmp/example-instance")
	if err != nil {
		t.Fatal(err)
	}
	launch, err := cli.Parse(c, args)
	if err != nil {
		t.Fatal(err)
	}
	if launch.Command != "start" || launch.Params["detach"] != false || launch.Globals["runtimeDir"] != "/tmp/example-instance" || launch.Globals["output"] != "text" {
		t.Fatalf("child arguments %s: %+v", args, launch)
	}
}

func TestInterruptedStartupReapsItsUnreadyChild(t *testing.T) {
	c, err := protocol.Load(resources.Protocol())
	if err != nil {
		t.Fatal(err)
	}
	dir := privateDir(t)
	// Simulate an executable still initializing, before it creates a listener.
	script := filepath.Join(dir, "slow-start")
	if err = os.WriteFile(script, []byte("#!/bin/sh\necho $$ > \"$2/child.pid\"\nexec sleep 60\n"), 0700); err != nil {
		t.Fatal(err)
	}
	timeout, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	ctx, interrupt := context.WithCancel(timeout)
	defer interrupt()
	exited := make(chan error, 1)
	go func() {
		_, err := detach(ctx, c, filepath.Join(dir, "control.sock"), filepath.Join(dir, "app.log"), script)
		exited <- err
	}()
	var pid int
	for pid == 0 {
		data, err := os.ReadFile(filepath.Join(dir, "child.pid"))
		if err == nil {
			pid, _ = strconv.Atoi(strings.TrimSpace(string(data)))
		}
		select {
		case <-time.After(5 * time.Millisecond):
		case err := <-exited:
			t.Fatalf("child exited before interruption: %v", err)
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	interrupt()
	select {
	case err := <-exited:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("startup cancellation: %v", err)
		}
	case <-timeout.Done():
		t.Fatal("child was not reaped")
	}
	if err := syscall.Kill(pid, 0); !errors.Is(err, syscall.ESRCH) {
		t.Fatalf("child PID %d still exists: %v", pid, err)
	}
}
