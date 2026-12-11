package cli

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"testing"
	"time"
)

// Hold a real admitted handler in cleanup after cancellation. Both tests can
// then observe shutdown deterministically, without guessing how fast it runs.
type heldCommand struct {
	client    *Client
	server    *Server
	logs      *bytes.Buffer
	completed <-chan error
	ordinary  <-chan error
	release   func()
}

func startHeldCommand(t *testing.T, ctx context.Context, grace time.Duration) *heldCommand {
	t.Helper()
	var output bytes.Buffer
	c, err := New([]string{"--runtime-dir", privateDir(t), "start"}, io.Discard, &output)
	if err != nil {
		t.Fatal(err)
	}
	server := c.Current.(*Server)
	server.grace = grace
	started := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	hold := func(ctx context.Context, _ struct{}) error {
		close(started)
		<-ctx.Done()
		<-release
		return ctx.Err()
	}
	held := NewCommand("hold", CommandSpec{Execution: "remote", Summary: "Wait for cleanup"}, noFlags[struct{}])
	c.commands.register(held)
	if err := c.Subscribe(held, hold); err != nil {
		t.Fatal(err)
	}
	completed := make(chan error, 1)
	finished := make(chan struct{})
	lifetime, stop := context.WithCancel(ctx)
	t.Cleanup(func() { stop(); unblock(); <-finished })
	go func() {
		defer close(finished)
		code, err := server.run(lifetime)
		if (code == 0) != (err == nil) {
			err = fmt.Errorf("inconsistent server exit %d: %w", code, err)
		}
		completed <- err
	}()
	client := newClient(server.socket, c.commands)
	for {
		_, err := client.Instance(ctx)
		if err == nil {
			break
		}
		if !IsOffline(err) {
			t.Fatal(err)
		}
		select {
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case err := <-completed:
			t.Fatalf("server exited before ready: %v", err)
		case <-time.After(time.Millisecond):
		}
	}
	ordinary := make(chan error, 1)
	go func() { ordinary <- client.Call(ctx, "hold", map[string]any{}, nil) }()
	select {
	case <-started:
	case err := <-ordinary:
		t.Fatalf("handler did not start: %v", err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	return &heldCommand{client: client, server: server, logs: &output, completed: completed, ordinary: ordinary, release: unblock}
}

func TestShutdownDrainsIndependentOfInitiatingConnection(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	h := startHeldCommand(t, ctx, shutdownGrace)
	disconnected := errors.New("output closed")
	// Returning an output error cancels the initiating command's HTTP request.
	err := h.client.Call(ctx, "shutdown", map[string]any{}, func(e Event) error {
		if e.Type != "event" || e.Message != waitingForCommands {
			t.Errorf("first shutdown frame: %+v", e)
		}
		return disconnected
	})
	if !errors.Is(err, disconnected) {
		t.Fatalf("expected disconnect, got %v", err)
	}
	instance, err := h.client.Instance(ctx)
	if err != nil || instance.State != "stopping" {
		t.Fatalf("status during drain: %v, %v", instance, err)
	}
	err = h.client.Call(ctx, "echo", map[string]any{"text": "new"}, nil)
	var stopping *CommandError
	if !errors.As(err, &stopping) || stopping.Code != "APPLICATION_STOPPING" {
		t.Fatalf("ordinary command admitted during shutdown: %v", err)
	}
	var final bool
	err = h.client.Call(ctx, "shutdown", map[string]any{}, func(e Event) error {
		switch e.Type {
		case "event":
			select {
			case <-h.server.drained:
				t.Error("drain finished while a handler is still running")
			default:
			}
			h.release()
		case "result":
			final = e.Message == shuttingDown && e.Data["state"] == "stopping"
		}
		return nil
	})
	if err != nil || !final {
		t.Fatalf("shutdown completion: final=%v error=%v", final, err)
	}
	var cancelled *CommandError
	if err := <-h.ordinary; !errors.As(err, &cancelled) || cancelled.Code != "CANCELLED" {
		t.Fatalf("ordinary command: %v", err)
	}
	if err := <-h.completed; err != nil {
		t.Fatal(err)
	}
	for _, message := range []string{waitingForCommands, shuttingDown} {
		if n := strings.Count(h.logs.String(), message+"\n"); n != 1 {
			t.Errorf("logged %q %d times", message, n)
		}
	}
}

func TestShutdownDeadlineReachesTheWaitingCaller(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	h := startHeldCommand(t, ctx, 250*time.Millisecond)
	var final bool
	err := h.client.Call(ctx, "shutdown", map[string]any{}, func(e Event) error {
		if e.Message == shuttingDown {
			final = true
		}
		return nil
	})
	var failure *CommandError
	if !errors.As(err, &failure) || failure.Code != "SHUTDOWN_FAILED" || final {
		t.Fatalf("timeout: final=%v error=%v", final, err)
	}
	h.release()
	<-h.ordinary
	if err := <-h.completed; !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("server deadline: %v", err)
	}
}
