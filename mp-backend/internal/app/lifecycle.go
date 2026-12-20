package app

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"slices"
	"sync"
	"time"

	"github.com/spf13/cobra"
	"mpcrm/internal/cli"
	"mpcrm/internal/config"
)

type lifecycleRequestKey struct{}

const (
	statusCommand      = "status"
	shutdownCommand    = "shutdown"
	shutdownGrace      = 10 * time.Second
	waitingForCommands = "Waiting for active commands"
	shuttingDown       = "Shutting down"
)

// App owns the instances shared by parallel requests, their ordinary request
// contexts and one shutdown operation. An App serves a single listener.
type App struct {
	services       *services
	control        *operatorActions
	settings       *config.Settings
	admin          sync.Mutex
	state          string
	lastError      string
	ordinary       context.Context
	cancelOrdinary context.CancelFunc
	instanceID     string
	started        time.Time
	grace          time.Duration

	mu         sync.Mutex
	deadline   time.Time
	active     int
	stopping   chan struct{}
	drained    chan struct{}
	cleaned    chan struct{}
	cleanupErr error // published by closing cleaned
}

// New assembles services without starting them. cleanup stops independently
// owned work and releases service dependencies after ordinary requests drain.
func New(providers []CommandProvider, cleanup func(context.Context) error) *App {
	ordinary, cancel := context.WithCancel(context.Background())
	idle := make(chan struct{})
	close(idle)
	return &App{
		services: &services{providers: slices.Clone(providers), cleanup: cleanup}, state: ready,
		ordinary: ordinary, cancelOrdinary: cancel, instanceID: rand.Text(), grace: shutdownGrace,
		stopping: make(chan struct{}), drained: idle, cleaned: make(chan struct{}),
	}
}

func (a *App) execute(ctx context.Context, r cli.Request, out, diagnostics io.Writer) error {
	var providers []CommandProvider
	if control, _ := ctx.Value(lifecycleRequestKey{}).(bool); !control {
		a.mu.Lock()
		if a.services != nil {
			providers = a.services.providers
		}
		a.mu.Unlock()
	}
	cmds := commandTree(a.status, a.shutdown, providers)
	return cli.RunRemote(ctx, r.Args, out, diagnostics, append(cmds, operatorCommands(a.operate)...))
}

func (a *App) admit(parent context.Context, r cli.Request) (context.Context, func(), error) {
	// Lifecycle operations never count themselves among the commands they drain.
	if len(r.Args) > 0 {
		switch r.Args[0] {
		case statusCommand, shutdownCommand, "maintenance", "migrate", "cache":
			return context.WithValue(parent, lifecycleRequestKey{}, true), func() {}, nil
		}
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.deadline.IsZero() {
		return nil, nil, &cli.CommandError{Code: "APPLICATION_STOPPING", Message: "Application is stopping", ExitCode: 1}
	}
	if a.state != ready {
		return nil, nil, pausedError(a.state)
	}
	if a.active == 0 {
		a.drained = make(chan struct{})
	}
	a.active++
	ctx, cancel := context.WithCancel(parent)
	stop := context.AfterFunc(a.ordinary, cancel)
	release := func() {
		stop()
		cancel()
		a.mu.Lock()
		defer a.mu.Unlock()
		a.active--
		if a.active == 0 {
			close(a.drained)
		}
	}
	return ctx, release, nil
}

func (a *App) requestShutdown() {
	a.mu.Lock()
	if !a.deadline.IsZero() {
		a.mu.Unlock()
		return
	}
	a.deadline = time.Now().Add(a.grace)
	close(a.stopping)
	a.mu.Unlock()
	a.cancelOrdinary()
}

func (a *App) status(cmd *cobra.Command) error {
	a.mu.Lock()
	state, issue, settings := a.state, a.lastError, a.settings
	if !a.deadline.IsZero() {
		state = "stopping"
	}
	a.mu.Unlock()
	uptime := time.Since(a.started).Milliseconds()
	if _, err := fmt.Fprintf(cmd.OutOrStdout(), "Application %s | PID %d | Protocol %d | Uptime %d ms\n", state, os.Getpid(), cli.Version, uptime); err != nil {
		return err
	}
	if issue != "" {
		if _, err := fmt.Fprintln(cmd.OutOrStdout(), issue); err != nil {
			return err
		}
	}
	var hint string
	switch state {
	case migrationRequired:
		hint = "Check mpcrm migrate status, then run mpcrm migrate --start."
	case migrationFailed:
		hint = "Check the server log. After correcting the error run mpcrm migrate --start."
	case startPending:
		hint = "Run mpcrm maintenance leave to start application services."
	}
	if hint != "" {
		if _, err := fmt.Fprintln(cmd.OutOrStdout(), hint); err != nil {
			return err
		}
	}
	result := map[string]any{
		"instanceId":       a.instanceID,
		"pid":              os.Getpid(),
		"protocolVersion":  cli.Version,
		"applicationState": state,
		"uptimeMs":         uptime,
	}
	if settings != nil {
		revision, _ := settings.Environment()
		result["settingsRevision"] = revision
		result["bundledDataServices"] = settings.BundledDataServices()
		if restart := settings.LastRestart(); restart.Revision != "" {
			result["settingsRestart"] = restart.Revision
			if restart.LoginOrigin != "" {
				result["settingsLoginOrigin"] = restart.LoginOrigin
				if _, err := fmt.Fprintln(cmd.OutOrStdout(), "Administrator sign-in required at", restart.LoginOrigin); err != nil {
					return err
				}
			}
			if restart.Failure != "" {
				result["settingsFailure"] = restart.Failure
				if _, err := fmt.Fprintln(cmd.OutOrStdout(), "Settings rollback:", restart.Failure); err != nil {
					return err
				}
			}
		}
	}
	if hint != "" {
		result["hint"] = hint
	}
	if issue != "" {
		result["lastError"] = issue
	}
	return cli.SetResult(cmd.Context(), result)
}

func (a *App) shutdown(cmd *cobra.Command) error {
	// A shutdown handler must never be counted among the requests it drains,
	// even if future Cobra settings introduce another invocation spelling.
	if allowed, _ := cmd.Context().Value(lifecycleRequestKey{}).(bool); !allowed {
		return cli.UsageError(errors.New("invoke shutdown as a top-level command"))
	}
	a.requestShutdown()
	if _, err := fmt.Fprintln(cmd.OutOrStdout(), waitingForCommands); err != nil {
		return err
	}
	select {
	case <-cmd.Context().Done():
		return cmd.Context().Err()
	case <-a.cleaned:
	}
	if a.cleanupErr != nil {
		return &cli.CommandError{Code: "SHUTDOWN_FAILED", Message: a.cleanupErr.Error(), ExitCode: 1}
	}
	if _, err := fmt.Fprintln(cmd.OutOrStdout(), shuttingDown); err != nil {
		return err
	}
	return cli.SetResult(cmd.Context(), map[string]any{"state": "stopping", "instanceId": a.instanceID, "pid": os.Getpid()})
}

// Serve owns listener until return. The caller retains the instance lock
// throughout Serve, including the last HTTP writes and resource cleanup.
func (a *App) Serve(ctx context.Context, listener net.Listener, output io.Writer) error {
	a.started = time.Now()
	sink := newLogSink(output)
	logs := log.New(sink, "", log.LstdFlags)
	server := cli.NewHTTPServer(a.execute, a.admit, logs)
	served := make(chan error, 1)
	go func() { served <- server.Serve(listener) }()
	logs.Printf("Control interface ready on %s", listener.Addr())
	var serveErr error
	select {
	case <-ctx.Done():
		a.requestShutdown()
	case <-a.stopping:
	case serveErr = <-served:
		served = nil
		a.requestShutdown()
	}
	logs.Print(waitingForCommands)
	// Reserve time within the same deadline to deliver success or a cleanup
	// error to all waiting callers before their HTTP connections close.
	reserve := min(time.Second, a.grace/4)
	cleanup, cancel := context.WithDeadline(context.Background(), a.deadline.Add(-reserve))
	a.cleanupErr = a.finishServices(cleanup)
	cancel()
	if a.cleanupErr == nil {
		logs.Print(shuttingDown)
	}
	close(a.cleaned)

	remaining, finish := context.WithDeadline(context.Background(), a.deadline)
	defer finish()
	err := server.Shutdown(remaining)
	if err != nil {
		err = errors.Join(err, server.Close())
	}
	if served != nil {
		serveErr = <-served
	}
	if errors.Is(serveErr, http.ErrServerClosed) {
		serveErr = nil
	}
	err = errors.Join(a.cleanupErr, serveErr, err)
	if err != nil {
		logs.Printf("Shutdown incomplete: %v", err)
	}
	sink.close(remaining)
	return err
}

func (a *App) finishServices(ctx context.Context) error {
	select {
	case <-ctx.Done():
		return fmt.Errorf("wait for active commands: %w", ctx.Err())
	case <-a.drained:
	}
	// External services should honor ctx. A stuck implementation cannot extend
	// the process's shutdown deadline.
	completed := make(chan error, 1)
	go func() {
		var err error
		defer func() {
			if v := recover(); v != nil {
				err = fmt.Errorf("service cleanup panic: %v", v)
			}
			completed <- err
		}()
		a.admin.Lock()
		defer a.admin.Unlock()
		err = a.services.stop(ctx, nil)
	}()
	select {
	case err := <-completed:
		return errors.Join(err, ctx.Err())
	case <-ctx.Done():
		return fmt.Errorf("stop services: %w", ctx.Err())
	}
}
