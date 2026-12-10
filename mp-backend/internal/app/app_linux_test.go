package app

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"mpcrm/internal/control"
	"mpcrm/internal/protocol"
	"mpcrm/resources"
)

// Registration adds a real, test-owned component while keeping the production
// catalog free of placeholder commands for future services.
func testCatalog(t *testing.T) *protocol.Catalog {
	t.Helper()
	var root map[string]json.RawMessage
	if err := json.Unmarshal(resources.Protocol(), &root); err != nil {
		t.Fatal(err)
	}
	var commands map[string]json.RawMessage
	if err := json.Unmarshal(root["commands"], &commands); err != nil {
		t.Fatal(err)
	}
	commands["activate"] = json.RawMessage(`{"execution":"remote","summary":"Activate worker","description":"Start the test worker","params":{},"examples":[],"result":{"schema":{"type":"object","properties":{}}}}`)
	var err error
	root["commands"], err = json.Marshal(commands)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(root)
	if err != nil {
		t.Fatal(err)
	}
	c, err := protocol.Load(raw)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestHostOwnsActivatedComponentAcrossRequests(t *testing.T) {
	c := testCatalog(t)
	var workerDone = make(chan struct{})
	manager := NewComponentManager(map[string]Component{"worker": func(ctx context.Context, ready func()) error {
		ready()
		<-ctx.Done()
		close(workerDone)
		return ctx.Err()
	}})
	activate := func(ctx context.Context, _ map[string]any, _ control.Emit) (map[string]any, error) {
		return map[string]any{}, manager.Start(ctx, "worker")
	}
	host, err := NewApplicationHost(c, manager, map[string]control.Handler{"activate": activate}, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	socket := filepath.Join(privateDir(t), "control.sock")
	lock, listener, err := listenPrivate(socket)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	served := make(chan error, 1)
	go func() { served <- host.Serve(ctx, listener) }()
	client := control.NewClient(socket, c)
	status := func(want string) {
		t.Helper()
		var component string
		err := client.Call(ctx, "status", map[string]any{}, func(e control.Event) error {
			if e.Type == "event" && e.Event == "component" {
				component, _ = e.Data["state"].(string)
			}
			if e.Type == "result" && (e.Data["applicationState"] != "ready" || e.Data["componentCount"] != int64(1)) {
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
	err = client.Call(launch, "activate", map[string]any{}, func(control.Event) error { return nil })
	disconnect()
	if err != nil {
		t.Fatal(err)
	}
	status("running")
	var ack string
	if err := client.Call(ctx, "shutdown", map[string]any{}, func(e control.Event) error {
		ack, _ = e.Data["state"].(string)
		return nil
	}); err != nil || ack != "stopping" {
		t.Fatalf("shutdown: %s %v", ack, err)
	}
	select {
	case err := <-served:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	select {
	case <-workerDone:
	default:
		t.Fatal("shutdown returned before the worker exited")
	}
	if _, err := os.Stat(socket); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("socket after shutdown: %v", err)
	}
}

func TestShutdownBudgetIncludesBlockedComponent(t *testing.T) {
	c := testCatalog(t)
	release := make(chan struct{})
	defer close(release)
	m := NewComponentManager(map[string]Component{"blocked": func(_ context.Context, ready func()) error {
		ready()
		<-release
		return nil
	}})
	if err := m.Start(context.Background(), "blocked"); err != nil {
		t.Fatal(err)
	}
	h, err := NewApplicationHost(c, m, map[string]control.Handler{"activate": func(context.Context, map[string]any, control.Emit) (map[string]any, error) {
		return map[string]any{}, nil
	}}, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	h.grace = 20 * time.Millisecond
	h.RequestShutdown()
	first := h.deadline
	h.RequestShutdown()
	if h.deadline != first {
		t.Fatal("shutdown extended its deadline")
	}
	listener, err := net.Listen("unix", filepath.Join(privateDir(t), "control.sock"))
	if err != nil {
		t.Fatal(err)
	}
	if err = h.Serve(context.Background(), listener); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("blocked shutdown: %v", err)
	}
}
