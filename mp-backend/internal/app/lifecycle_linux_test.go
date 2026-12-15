package app

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/spf13/cobra"
	"mpcrm/internal/cli"
)

type testCommand func() *cobra.Command

func (f testCommand) Commands() *cobra.Command { return f() }

type testProcess struct {
	client *cli.Client
	result chan error
}

func serveApp(t *testing.T, application *App, logs io.Writer) *testProcess {
	t.Helper()
	dir, err := os.MkdirTemp("", "mp-app-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	socket := filepath.Join(dir, "control.sock")
	lock, ln, err := cli.ListenPrivate(socket)
	if err != nil {
		t.Fatal(err)
	}
	lifetime, stop := context.WithCancel(context.Background())
	result := make(chan error, 1)
	done := make(chan struct{})
	go func() {
		err := application.Serve(lifetime, ln, logs)
		lock.Close()
		result <- err
		close(done)
	}()
	t.Cleanup(func() { stop(); <-done })
	return &testProcess{cli.NewClient(socket), result}
}

func (p *testProcess) call(ctx context.Context, cb func(cli.Frame) error, args ...string) error {
	return p.client.Call(ctx, cli.Request{Version: cli.Version, Args: args, Cwd: "/tmp"}, cb)
}

func TestShutdownWaitsForOrdinaryCommandsAfterInitiatorDisconnects(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	started, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	defer unblock()
	var ordinaryEnded atomic.Bool
	hold := testCommand(func() *cobra.Command {
		return &cobra.Command{Use: "hold", RunE: func(cmd *cobra.Command, _ []string) error {
			close(started)
			<-cmd.Context().Done()
			<-release
			ordinaryEnded.Store(true)
			return cmd.Context().Err()
		}}
	})
	var cleanups atomic.Int32
	application := New([]CommandProvider{hold}, func(context.Context) error {
		cleanups.Add(1)
		if !ordinaryEnded.Load() {
			return errors.New("shared resources closed during an active command")
		}
		return nil
	})
	p := serveApp(t, application, io.Discard)
	ordinary := make(chan error, 1)
	go func() { ordinary <- p.call(ctx, nil, "hold") }()
	select {
	case <-started:
	case err := <-ordinary:
		t.Fatalf("command did not start: %v", err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	lost := errors.New("output closed")
	err := p.call(ctx, func(f cli.Frame) error {
		if f.Type != "output" || f.Text != waitingForCommands+"\n" {
			t.Errorf("first frame: %+v", f)
		}
		return lost
	}, "shutdown", "--")
	if !errors.Is(err, lost) {
		t.Fatalf("initiator disconnect: %v", err)
	}
	err = p.call(ctx, nil, "hold")
	var stopping *cli.CommandError
	if !errors.As(err, &stopping) || stopping.Code != "APPLICATION_STOPPING" {
		t.Fatalf("ordinary admission: %v", err)
	}
	var status string
	if err = p.call(ctx, func(f cli.Frame) error {
		if f.Type == "result" {
			data, _ := f.Data.(map[string]any)
			status, _ = data["applicationState"].(string)
		}
		return nil
	}, "status"); err != nil || status != "stopping" {
		t.Fatalf("status: %s %v", status, err)
	}
	var output strings.Builder
	var final bool
	err = p.call(ctx, func(f cli.Frame) error {
		if f.Type == "output" {
			output.WriteString(f.Text)
			if f.Text == waitingForCommands+"\n" {
				unblock()
			}
		}
		if f.Type == "result" {
			final = cleanups.Load() == 1 && f.ExitCode == 0
		}
		return nil
	}, "shutdown", "--")
	if err != nil || !final || output.String() != waitingForCommands+"\n"+shuttingDown+"\n" {
		t.Fatalf("shutdown frames: %q, final=%v, error=%v", output.String(), final, err)
	}
	if err := <-ordinary; err == nil {
		t.Fatal("cancelled ordinary request succeeded")
	}
	if err := <-p.result; err != nil {
		t.Fatal(err)
	}
}

type blockedWriter struct {
	started chan struct{}
	release chan struct{}
	once    sync.Once
}

func (w *blockedWriter) Write(p []byte) (int, error) {
	w.once.Do(func() { close(w.started) })
	<-w.release
	return len(p), nil
}

func TestBlockedCleanupAndLogsRespectOneDeadline(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	logs := &blockedWriter{started: make(chan struct{}), release: make(chan struct{})}
	defer close(logs.release)
	release := make(chan struct{})
	defer close(release)
	application := New(nil, func(context.Context) error { <-release; return nil })
	application.grace = 250 * time.Millisecond
	p := serveApp(t, application, logs)
	select {
	case <-logs.started:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	var finalSuccess bool
	err := p.call(ctx, func(f cli.Frame) error {
		if f.Type == "result" && f.ExitCode == 0 || f.Text == shuttingDown+"\n" {
			finalSuccess = true
		}
		return nil
	}, "shutdown")
	var failure *cli.CommandError
	if !errors.As(err, &failure) || failure.Code != "SHUTDOWN_FAILED" || finalSuccess {
		t.Fatalf("timeout: success=%v error=%v", finalSuccess, err)
	}
	select {
	case err := <-p.result:
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("shutdown timeout: %v", err)
		}
	case <-ctx.Done():
		t.Fatalf("stalled writer prevented exit: %v", ctx.Err())
	}
}

func TestIndependentCleanupErrorSurvivesCancellation(t *testing.T) {
	flush := fmt.Errorf("flush failed")
	application := New(nil, func(context.Context) error { return errors.Join(context.Canceled, flush) })
	p := serveApp(t, application, io.Discard)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	var failure *cli.CommandError
	if err := p.call(ctx, nil, "shutdown"); !errors.As(err, &failure) || failure.Code != "SHUTDOWN_FAILED" || !strings.Contains(failure.Message, "flush failed") {
		t.Fatalf("missing cleanup failure: %v", err)
	}
	if err := <-p.result; !errors.Is(err, flush) {
		t.Fatalf("server exit: %v", err)
	}
}
