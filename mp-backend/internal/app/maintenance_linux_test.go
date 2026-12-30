package app

import (
	"context"
	"errors"
	"io"
	"sync/atomic"
	"testing"
	"time"

	"github.com/spf13/cobra"
	"mpcrm/internal/cli"
	"mpcrm/internal/config"
	"mpcrm/internal/redis"
)

func TestMaintenanceSettingsSnapshotRequiresPause(t *testing.T) {
	for _, name := range []string{"DB_NAME", "DB_USER", "DB_PASSWORD", "REDIS_PASSWORD"} {
		t.Setenv(name, "fixture")
	}
	settings, err := config.OpenSettings("", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	revision, _ := settings.Environment()
	if _, _, err := settings.Save(revision, []config.Change{{Name: "GOOGLE_OAUTH_CLIENT_SECRET", Value: new("private")}}); err != nil {
		t.Fatal(err)
	}
	a := New(nil, nil)
	a.settings = settings
	a.control = &operatorActions{pause: func(bool) error { return nil }}
	p := serveApp(t, a, io.Discard)
	var snapshot string
	capture := func() error {
		return p.call(t.Context(), func(frame cli.Frame) error {
			if frame.Type == "result" {
				data, _ := frame.Data.(map[string]any)
				snapshot, _ = data["accepted"].(string)
			}
			return nil
		}, "maintenance", "settings-snapshot")
	}
	if capture() == nil || snapshot != "" {
		t.Fatal("snapshot permitted before drain")
	}
	if err := p.call(t.Context(), nil, "maintenance", "enter"); err != nil {
		t.Fatal(err)
	}
	if err := capture(); err != nil || snapshot == "" {
		t.Fatalf("missing encrypted state during maintenance: %v", err)
	}
}

func TestMaintenanceDrainsAndResumesWithoutLosingControl(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	started, release := make(chan struct{}), make(chan struct{})
	hold := testCommand(func() *cobra.Command {
		return &cobra.Command{Use: "hold", RunE: func(cmd *cobra.Command, _ []string) error {
			close(started)
			select {
			case <-release:
				return nil
			case <-cmd.Context().Done():
				return cmd.Context().Err()
			}
		}}
	})
	var closed, paused, blocked atomic.Bool
	a := New([]CommandProvider{hold}, func(context.Context) error { closed.Store(true); return nil })
	a.services.quiesce = func(context.Context) error { blocked.Store(true); return nil }
	a.control = &operatorActions{
		pause: func(value bool) error { paused.Store(value); return nil },
		clear: func(context.Context) (redis.CacheClearResult, error) { return redis.CacheClearResult{Sessions: 4}, nil },
		launch: func(context.Context) (*services, error) {
			return &services{providers: []CommandProvider{testCommand(func() *cobra.Command {
				return &cobra.Command{Use: "replacement", RunE: func(*cobra.Command, []string) error { return nil }}
			})}}, nil
		},
	}
	p := serveApp(t, a, io.Discard)
	run := func(args ...string) error { return p.call(ctx, func(cli.Frame) error { return nil }, args...) }
	if run("cache", "clear") == nil {
		t.Fatal("cache cleared while running")
	}
	finished := make(chan error, 1)
	go func() { finished <- run("hold") }()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	entered := make(chan error, 1)
	go func() { entered <- run("maintenance", "enter") }()
	for !paused.Load() || !blocked.Load() {
		select {
		case err := <-entered:
			t.Fatal("premature", err)
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(time.Millisecond):
		}
	}
	if closed.Load() || run("hold") == nil || run("maintenance", "leave") == nil {
		t.Fatal("admitted work or closed resources before drain")
	}
	if err := run("status"); err != nil {
		t.Fatal(err)
	}
	close(release)
	if err := <-finished; err != nil {
		t.Fatal(err)
	}
	if err := <-entered; err != nil || !closed.Load() {
		t.Fatal("stopped", err)
	}
	for _, args := range [][]string{{"metadata", "apply"}, {"migrate", "--start"}} {
		var e *cli.CommandError
		if err := run(args...); !errors.As(err, &e) || e.Code != "APPLICATION_PAUSED" {
			t.Fatal(args, err)
		}
	}
	if err := run("cache", "clear"); err != nil {
		t.Fatal(err)
	}
	if err := run("maintenance", "leave"); err != nil || paused.Load() {
		t.Fatal("resume", err)
	}
	if err := run("replacement"); err != nil {
		t.Fatal(err)
	}
}

func TestMaintenanceFailedDrainNeverReportsSuccess(t *testing.T) {
	a := New(nil, func(context.Context) error { return errors.New("stop failed") })
	a.control = &operatorActions{pause: func(bool) error { return nil }}
	p := serveApp(t, a, io.Discard)
	for _, cmd := range [][]string{{"maintenance", "enter"}, {"maintenance", "enter"}, {"maintenance", "leave"}, {"cache", "clear"}} {
		if err := p.call(t.Context(), nil, cmd...); err == nil {
			t.Fatal(cmd)
		}
	}
}

func TestMaintenanceResumeFailuresKeepPersistentHold(t *testing.T) {
	for _, test := range []struct {
		name                                  string
		removeFails, startFails, restoreFails bool
		want                                  string
	}{
		{"marker removal", true, false, false, paused},
		{"startup", false, true, false, paused},
		{"cannot restore marker", true, false, true, drainFailed},
	} {
		t.Run(test.name, func(t *testing.T) {
			var hold, launched, releasing atomic.Bool
			a := New(nil, nil)
			a.control = &operatorActions{
				pause: func(value bool) error {
					if !value {
						releasing.Store(true)
					}
					if value && test.restoreFails && releasing.Load() {
						return errors.New("marker unavailable")
					}
					hold.Store(value)
					if !value && test.removeFails {
						return errors.New("sync failed")
					}
					return nil
				},
				launch: func(context.Context) (*services, error) {
					launched.Store(true)
					if test.startFails {
						return nil, errors.New("startup unavailable")
					}
					return &services{}, nil
				},
			}
			p := serveApp(t, a, io.Discard)
			if err := p.call(t.Context(), nil, "maintenance", "enter"); err != nil {
				t.Fatal(err)
			}
			if err := p.call(t.Context(), nil, "maintenance", "leave"); err == nil {
				t.Fatal("resume succeeded")
			}
			a.mu.Lock()
			state := a.state
			a.mu.Unlock()
			if state != test.want || launched.Load() == test.removeFails || hold.Load() == test.restoreFails {
				t.Fatalf("state=%s launched=%t hold=%t", state, launched.Load(), hold.Load())
			}
		})
	}
}

func TestMaintenanceShutdownDuringDrainCleansUpOnce(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	var cleanups atomic.Int32
	a := New(nil, func(context.Context) error { cleanups.Add(1); return nil })
	a.control = &operatorActions{pause: func(bool) error { return nil }}
	quiescing := make(chan struct{})
	a.services.quiesce = func(context.Context) error { close(quiescing); return nil }
	p := serveApp(t, a, io.Discard)
	ordinary, release, err := a.admit(ctx, cli.Request{Args: []string{"hold"}})
	if err != nil {
		t.Fatal(err)
	}
	entered := make(chan error, 1)
	go func() { entered <- p.call(ctx, nil, "maintenance", "enter") }()
	select {
	case <-quiescing:
	case <-ctx.Done():
		release()
		t.Fatal(ctx.Err())
	}
	a.requestShutdown()
	<-ordinary.Done()
	select {
	case err := <-entered:
		release()
		t.Fatalf("drain abandoned before cleanup: %v", err)
	case <-time.After(20 * time.Millisecond):
	}
	release()
	if err := <-p.result; err != nil || cleanups.Load() != 1 {
		t.Fatalf("cleanup count=%d, shutdown=%v", cleanups.Load(), err)
	}
}

func TestManualMigrationRetryBeforeFirstActivation(t *testing.T) {
	a := New(nil, nil)
	a.state, a.services = migrationRequired, nil
	var attempts, launches atomic.Int32
	a.control = &operatorActions{
		migrate: func(context.Context, io.Writer) error {
			if attempts.Add(1) == 1 {
				return &cli.CommandError{Code: "INSTALLATION_FAILED", Message: "Check catalog.", ExitCode: 1}
			}
			return nil
		},
		launch: func(context.Context) (*services, error) {
			launches.Add(1)
			return &services{}, nil
		},
	}
	p := serveApp(t, a, io.Discard)
	run := func(args ...string) error { return p.call(t.Context(), nil, args...) }
	var e *cli.CommandError
	if err := run("migrate", "--start"); !errors.As(err, &e) || e.Code != "MIGRATION_FAILED" {
		t.Fatal(err)
	}
	if err := run("status"); err != nil {
		t.Fatal(err)
	}
	if err := run("maintenance", "leave"); err == nil {
		t.Fatal("started without a successful migration")
	}
	if err := run("migrate"); err != nil || launches.Load() != 0 {
		t.Fatal("offline retry", err)
	}
	if err := run("maintenance", "leave"); err != nil || launches.Load() != 1 {
		t.Fatal("activation", err)
	}
}
