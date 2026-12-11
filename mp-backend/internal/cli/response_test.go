package cli

import (
	"bytes"
	"context"
	"errors"
	"log"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestEndFlushesBeforeServerHandlerReturns(t *testing.T) {
	for _, code := range []int{0, 17} {
		t.Run(strconv.Itoa(code), func(t *testing.T) {
			c := catalog(t)
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			var logs bytes.Buffer
			console := &CLI{}
			console.console = log.New(&logs, "", 0)
			mode := &Server{cli: console}
			console.Current = mode
			release := make(chan struct{})
			defer close(release)
			ended := make(chan error, 1)
			handler := func(ctx context.Context, _ map[string]any) error {
				if err := console.Response(ctx, "running"); err != nil {
					return err
				}
				err := console.End(ctx, code)
				if err == nil && console.Response(ctx, "too late") == nil {
					err = errors.New("output after End accepted")
				}
				if err == nil && console.End(ctx, 0) == nil {
					err = errors.New("second End accepted")
				}
				ended <- err
				<-release
				return errors.New("subscriber returned after End")
			}
			registry := handlers(c, nil)
			registry["echo"] = handler
			d, err := prepareTestDispatcher(c, console, registry, context.Background())
			if err != nil {
				t.Fatal(err)
			}
			path := serve(t, d)
			var events []Event
			err = newClient(path, c).Call(ctx, "echo", map[string]any{"text": "x"}, func(e Event) error { events = append(events, e); return nil })
			if got := ExitCode(err); got != code {
				t.Fatalf("expected exit %d: %v", code, err)
			}
			if len(events) != 2 || events[0].Message != "running" || events[1].Type != "result" || (events[1].Error != nil) != (code != 0) {
				t.Fatalf("unexpected stream %#v", events)
			}
			if err := <-ended; err != nil {
				t.Fatal(err)
			}
			if got := logs.String(); !strings.Contains(got, "running") || strings.Contains(got, "too late") {
				t.Fatalf("console: %q", got)
			}
		})
	}
}

func TestClientEndIsLocalAndRunsOnce(t *testing.T) {
	var frames []Event
	mode := &Client{render: func(e Event) error { frames = append(frames, e); return nil }}
	console := &CLI{Current: mode}
	if err := console.Response(t.Context(), "local output"); err != nil {
		t.Fatal(err)
	}
	if err := console.End(t.Context(), 42); err != nil {
		t.Fatal(err)
	}
	if err := console.End(t.Context(), 0); err == nil {
		t.Fatal("second End accepted")
	}
	if err := console.Response(t.Context(), "late"); err == nil {
		t.Fatal("response after End accepted")
	}
	if len(frames) != 2 || frames[0].Message != "local output" || frames[1].Error.ExitCode() != 42 || mode.exitCode != 42 || !mode.ended {
		t.Fatalf("exit %d, frames %#v", mode.exitCode, frames)
	}
}

func TestExitCodeUsesCanonicalReservedCodes(t *testing.T) {
	for _, test := range []struct {
		code string
		want int
	}{
		{"EXIT_128", 128}, {"EXIT_255", 255}, {"EXIT_001", 1}, {"EXIT_-1", 1}, {"EXIT_256", 1}, {"INVALID_PARAMS", 1}, {"EXIT_2junk", 1},
	} {
		err := &CommandError{Code: test.code}
		if code := err.ExitCode(); code != test.want {
			t.Errorf("%q: got %d", test.code, code)
		}
	}
}

func TestClientConsumePreservesOutputFailureAcrossEnd(t *testing.T) {
	failure := errors.New("output closed")
	calls := 0
	mode := &Client{render: func(Event) error { calls++; return failure }}
	c := &CLI{Current: mode}
	if err := c.Response(t.Context(), "first"); !errors.Is(err, failure) {
		t.Fatal(err)
	}
	if err := c.End(t.Context(), 0); !errors.Is(err, failure) {
		t.Fatal(err)
	}
	if !mode.ended || mode.exitCode != 1 || calls != 1 {
		t.Fatalf("ended %t, exit %d, renders %d", mode.ended, mode.exitCode, calls)
	}
}
