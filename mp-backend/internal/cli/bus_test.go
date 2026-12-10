package cli

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"strings"
	"sync"
	"testing"

	"mpcrm/resources"
)

// Each service sees its own typed arguments and its own caller's output channel.
func TestTypedEchoSubscriptionsAreRequestScoped(t *testing.T) {
	c := testCatalog(t, resources.Protocol())
	var console bytes.Buffer
	bus := New(c, &console)
	both := make(chan struct{}, 2)
	release := make(chan struct{})
	err := EchoCommand.Subscribe(bus, func(ctx context.Context, args EchoArgs) (Reply, error) {
		both <- struct{}{}
		<-release
		err := bus.Echo(ctx, args.Text)
		return Reply{Message: fmt.Sprintf("sent %d", args.Count)}, err
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := EchoCommand.Subscribe(bus, func(context.Context, EchoArgs) (Reply, error) { return Reply{}, nil }); err == nil {
		t.Fatal("duplicate subscription")
	}
	var wg sync.WaitGroup
	for _, value := range []string{"first", "second"} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			var messages []string
			reply, err := bus.handlers["echo"](context.Background(), map[string]any{"text": value, "count": int64(1), "intervalMs": int64(0)}, func(name, text string, data map[string]any) error { messages = append(messages, text); return nil })
			if err != nil || reply.Message != "sent 1" || len(messages) != 1 || messages[0] != value {
				t.Errorf("%s: %v %v %v", value, messages, reply, err)
			}
		}()
	}
	<-both
	<-both
	close(release)
	wg.Wait()
	for _, text := range []string{"first", "second"} {
		if !strings.Contains(console.String(), text) {
			t.Fatalf("missing console text %s", text)
		}
	}
}

func TestSlowShutdownObserverDoesNotBlockCleanup(t *testing.T) {
	bus := New(testCatalog(t, resources.Protocol()), io.Discard)
	owner := bus.LifecycleContext(context.Background())
	observe := func(send emitFrame) *Observation {
		return bus.ObserveShutdown(context.WithValue(context.Background(), outputKey{}, outputRoute{bus: bus, send: send}))
	}
	slow := observe(nil)
	defer slow.Close()
	// Fill only this observer's backlog; the lifecycle writer must stay usable.
	line := strings.Repeat("x", maxFrame/3)
	for range 4 {
		if err := bus.Echo(owner, line); err != nil {
			t.Fatal(err)
		}
	}
	var output []string
	fast := observe(func(_ string, text string, _ map[string]any) error { output = append(output, text); return nil })
	defer fast.Close()
	if err := bus.Echo(owner, "last"); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	close(done)
	if err := slow.Forward(context.Background(), done); err == nil {
		t.Fatal("truncated observation reported success")
	}
	if err := fast.Forward(context.Background(), done); err != nil || len(output) != 1 || output[0] != "last" {
		t.Fatal(output, err)
	}
}
