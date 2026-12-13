package cli

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestInterruptedStartupReapsItsUnreadyChild(t *testing.T) {
	dir := privateDir(t)
	// Simulate an executable still initializing, before it creates a listener.
	script := filepath.Join(dir, "slow-start")
	if err := os.WriteFile(script, []byte("#!/bin/sh\necho $$ > \"$2/child.pid\"\nexec sleep 60\n"), 0700); err != nil {
		t.Fatal(err)
	}
	timeout, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	ctx, interrupt := context.WithCancel(timeout)
	defer interrupt()
	exited := make(chan error, 1)
	go func() {
		_, err := detach(ctx, filepath.Join(dir, "control.sock"), filepath.Join(dir, "app.log"), script)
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

func TestDetachedChildCanAlreadyBeUnderOperatorControl(t *testing.T) {
	for _, state := range []string{"migrating", "starting", "draining", "start_pending", "maintenance", "maintenance_failed", "clearing_cache"} {
		t.Run(state, func(t *testing.T) {
			socket := serveUnix(t, NewHTTPServer(func(ctx context.Context, _ Request, _, _ io.Writer) error {
				return SetResult(ctx, map[string]any{"instanceId": "child", "pid": os.Getpid(), "protocolVersion": Version, "applicationState": state})
			}, nil, nil))
			ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
			defer cancel()
			if got, err := readyInstance(ctx, socket, os.Getpid()); err != nil || got.State != state {
				t.Fatalf("%v: %v", got, err)
			}
		})
	}
}
