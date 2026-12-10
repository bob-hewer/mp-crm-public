package app

import (
	"context"
	"sync/atomic"
	"testing"
	"time"
)

func TestExplicitComponentLifetime(t *testing.T) {
	var count atomic.Int32
	canStart := make(chan struct{})
	entered := make(chan struct{})
	ended := make(chan struct{})
	manager := NewComponentManager(context.Background(), map[string]Component{
		"worker": func(ctx context.Context, ready func()) error {
			count.Add(1)
			close(entered)
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-canStart:
			}
			ready()
			<-ctx.Done()
			close(ended)
			return ctx.Err()
		},
	})
	if got := manager.Snapshot()[0].State; got != "stopped" {
		t.Fatal(got)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	request, disconnect := context.WithCancel(ctx)
	started := make(chan error, 2)
	go func() { started <- manager.Start(request, "worker") }()
	select {
	case <-entered:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	go func() { started <- manager.Start(request, "worker") }()
	if got := manager.Snapshot()[0].State; got != "starting" {
		t.Fatal(got)
	}
	close(canStart)
	for range 2 {
		if err := <-started; err != nil {
			t.Fatal(err)
		}
	}
	disconnect()
	if got := manager.Snapshot()[0].State; got != "running" || count.Load() != 1 {
		t.Fatal(got, count.Load())
	}
	if err := manager.Stop(ctx, "worker"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-ended:
	default:
		t.Fatal("stop returned before component exit")
	}
	if got := manager.Snapshot()[0].State; got != "stopped" {
		t.Fatal(got)
	}
}
