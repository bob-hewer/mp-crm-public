package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"mpcrm/internal/cli"
	"mpcrm/resources"
)

// Registration adds a real, test-owned component while keeping the production
// catalog free of placeholder commands for future services.
func testCatalog(t *testing.T) *cli.Catalog {
	t.Helper()
	var root map[string]json.RawMessage
	if err := json.Unmarshal(resources.Protocol(), &root); err != nil {
		t.Fatal(err)
	}
	var commands map[string]json.RawMessage
	if err := json.Unmarshal(root["commands"], &commands); err != nil {
		t.Fatal(err)
	}
	commands["activate"] = json.RawMessage(`{"execution":"remote","summary":"Activate worker","description":"Start the test worker","params":{},"examples":[]}`)
	var err error
	root["commands"], err = json.Marshal(commands)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(root)
	if err != nil {
		t.Fatal(err)
	}
	c, err := cli.Load(raw)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

var activate = cli.NewCommand("activate", func(map[string]any) (struct{}, error) { return struct{}{}, nil })

func TestHostOwnsActivatedComponentAcrossRequests(t *testing.T) {
	c := testCatalog(t)
	var logs bytes.Buffer
	bus := cli.New(c, &logs)
	entered, release, workerDone := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var releaseOnce sync.Once
	unblock := func() { releaseOnce.Do(func() { close(release) }) }
	defer unblock()
	manager := NewComponentManager(bus.LifecycleContext(context.Background()), map[string]Component{"worker": func(ctx context.Context, ready func()) error {
		ready()
		<-ctx.Done()
		if err := bus.Echo(ctx, "Worker flushing"); err != nil {
			return err
		}
		close(entered)
		<-release
		close(workerDone)
		return bus.Echo(ctx, "Worker finished flushing")
	}})
	if err := activate.Subscribe(bus, func(ctx context.Context, _ struct{}) (cli.Reply, error) {
		return cli.Reply{Data: map[string]any{}}, manager.Start(ctx, "worker")
	}); err != nil {
		t.Fatal(err)
	}
	host, err := NewApplicationHost(bus, manager)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	client, served, socket := serveTestHost(t, ctx, c, host)
	status := func(want string) {
		t.Helper()
		var component string
		err := client.Call(ctx, "status", map[string]any{}, func(e cli.Event) error {
			if e.Type == "event" && e.Event == "component" {
				component, _ = e.Data["state"].(string)
			}
			if e.Type == "result" && (e.Data["applicationState"] != "ready" || e.Data["componentCount"] != json.Number("1")) {
				t.Errorf("status: %v", e.Data)
			}
			return nil
		})
		if err != nil || component != want {
			t.Fatalf("status: worker=%q, want %q; error=%v", component, want, err)
		}
	}
	status("stopped")
	launch, disconnect := context.WithCancel(ctx)
	err = client.Call(launch, "activate", map[string]any{}, nil)
	disconnect()
	if err != nil {
		t.Fatal(err)
	}
	status("running")

	// Losing the initiating client must neither cancel shutdown nor give later
	// callers a fresh deadline. A second client can observe the remaining work.
	observer, leave := context.WithCancel(ctx)
	defer leave()
	flushed := make(chan struct{})
	lost := make(chan error, 1)
	go func() {
		lost <- client.Call(observer, "shutdown", map[string]any{}, func(e cli.Event) error {
			if e.Message == "Worker flushing" {
				close(flushed)
			}
			return nil
		})
	}()
	for _, ch := range []chan struct{}{entered, flushed} {
		select {
		case <-ch:
		case err := <-lost:
			t.Fatalf("shutdown ended before worker flush: %v", err)
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	leave()
	if err := <-lost; err == nil {
		t.Fatal("disconnected client received success")
	}
	host.mu.Lock()
	firstDeadline := host.deadline
	host.mu.Unlock()
	activeErr := client.Call(ctx, "echo", map[string]any{"text": "do not admit"}, nil)
	var stopping *cli.CommandError
	if !errors.As(activeErr, &stopping) || stopping.Code != "APPLICATION_STOPPING" {
		t.Fatalf("new command admitted: %v", activeErr)
	}

	// The shutdown subscription is installed before handlers issue this
	// request-local observation; registration therefore precedes worker release.
	waitForObserver := make(chan struct{})
	released := false
	go func() {
		select {
		case <-waitForObserver:
		case <-ctx.Done():
		}
		unblock()
	}()
	var messages []string
	err = client.Call(ctx, "shutdown", map[string]any{}, func(e cli.Event) error {
		if e.Type == "event" {
			messages = append(messages, e.Message)
			if e.Message == "Shutdown already in progress" && !released {
				released = true
				close(waitForObserver)
			}
		}
		if e.Type == "result" {
			messages = append(messages, e.Message)
			if e.Data["state"] != "stopping" {
				t.Errorf("shutdown result: %v", e.Data)
			}
			select {
			case <-workerDone:
			default:
				t.Error("success before component exit")
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	host.mu.Lock()
	finalDeadline := host.deadline
	host.mu.Unlock()
	if finalDeadline != firstDeadline {
		t.Fatal("repeated shutdown extended deadline")
	}
	if len(messages) < 3 || messages[len(messages)-1] != "Shutting down" || !strings.Contains(strings.Join(messages, "|"), "Worker finished flushing|Component worker: stopped") {
		t.Fatalf("progress: %v", messages)
	}
	select {
	case err := <-served:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	for _, message := range []string{"Stopping components", "Worker flushing", "Worker finished flushing", "Shutting down"} {
		if n := strings.Count(logs.String(), message+"\n"); n != 1 {
			t.Errorf("logged %q %d times: %s", message, n, logs.String())
		}
	}
	if _, err := os.Stat(socket); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("socket after shutdown: %v", err)
	}
}

func serveTestHost(t *testing.T, ctx context.Context, c *cli.Catalog, h *ApplicationHost) (*cli.Client, <-chan error, string) {
	t.Helper()
	socket := filepath.Join(privateDir(t), "control.sock")
	lock, listener, err := listenPrivate(socket)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { err := h.Serve(ctx, listener); lock.Close(); done <- err }()
	return cli.NewClient(socket, c), done, socket
}

func TestShutdownBudgetIncludesBlockedComponent(t *testing.T) {
	c, err := cli.Load(resources.Protocol())
	if err != nil {
		t.Fatal(err)
	}
	bus := cli.New(c, io.Discard)
	release := make(chan struct{})
	defer close(release)
	m := NewComponentManager(bus.LifecycleContext(context.Background()), map[string]Component{"blocked": func(_ context.Context, ready func()) error {
		ready()
		<-release
		return nil
	}})
	if err := m.Start(context.Background(), "blocked"); err != nil {
		t.Fatal(err)
	}
	h, err := NewApplicationHost(bus, m)
	if err != nil {
		t.Fatal(err)
	}
	h.grace = 150 * time.Millisecond
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	client, served, _ := serveTestHost(t, ctx, c, h)
	var messages []string
	err = client.Call(ctx, "shutdown", map[string]any{}, func(e cli.Event) error { messages = append(messages, e.Message); return nil })
	var failure *cli.CommandError
	if !errors.As(err, &failure) || failure.Code != "SHUTDOWN_FAILED" {
		t.Fatalf("expected shutdown failure, got %v", err)
	}
	if strings.Contains(strings.Join(messages, "|"), "Shutting down") {
		t.Fatalf("false success: %v", messages)
	}
	if err := <-served; !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("blocked shutdown: %v", err)
	}
}

func TestShutdownWaitsForOrdinaryHandlerCleanup(t *testing.T) {
	c := testCatalog(t)
	bus := cli.New(c, io.Discard)
	started, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	defer unblock()
	if err := activate.Subscribe(bus, func(ctx context.Context, _ struct{}) (cli.Reply, error) {
		close(started)
		<-ctx.Done()
		<-release
		return cli.Reply{}, ctx.Err()
	}); err != nil {
		t.Fatal(err)
	}
	manager := NewComponentManager(bus.LifecycleContext(context.Background()), nil)
	host, err := NewApplicationHost(bus, manager)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	client, served, _ := serveTestHost(t, ctx, c, host)
	ordinary := make(chan error, 1)
	go func() { ordinary <- client.Call(ctx, "activate", map[string]any{}, nil) }()
	select {
	case <-started:
	case err := <-ordinary:
		t.Fatalf("command failed to start: %v", err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	var released bool
	err = client.Call(ctx, "shutdown", map[string]any{}, func(e cli.Event) error {
		switch e.Message {
		case "Waiting for active commands":
			select {
			case <-host.finished:
				t.Error("shutdown finished while handler was still cleaning up")
			default:
			}
			unblock()
			released = true
		case "Shutting down":
			if !released {
				t.Error("final message preceded active request drain")
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if !released {
		t.Fatal("no progress while draining ordinary command")
	}
	var cancelled *cli.CommandError
	if err := <-ordinary; !errors.As(err, &cancelled) || cancelled.Code != "CANCELLED" {
		t.Fatalf("expected ordinary request cancellation, got %v", err)
	}
	if err := <-served; err != nil {
		t.Fatal(err)
	}
}

func TestQuietComponentReportsItsShutdownFailure(t *testing.T) {
	catalog, err := cli.Load(resources.Protocol())
	if err != nil {
		t.Fatal(err)
	}
	bus := cli.New(catalog, io.Discard)
	flushErr := errors.New("flush failed")
	manager := NewComponentManager(bus.LifecycleContext(context.Background()), map[string]Component{
		"queue": func(ctx context.Context, ready func()) error {
			ready()
			<-ctx.Done()
			return flushErr
		},
	})
	host, err := NewApplicationHost(bus, manager)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	if err := manager.Start(ctx, "queue"); err != nil {
		t.Fatal(err)
	}
	client, served, _ := serveTestHost(t, ctx, catalog, host)
	var state string
	err = client.Call(ctx, "shutdown", map[string]any{}, func(e cli.Event) error {
		if e.Event == "component" && e.Data["name"] == "queue" {
			state, _ = e.Data["state"].(string)
		}
		return nil
	})
	var failure *cli.CommandError
	if !errors.As(err, &failure) || failure.Code != "SHUTDOWN_FAILED" || state != "failed" {
		t.Fatalf("quiet component state=%q, shutdown error=%v", state, err)
	}
	if err := <-served; !errors.Is(err, flushErr) {
		t.Fatalf("missing component error: %v", err)
	}
}
