package app

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"

	"github.com/spf13/cobra"
	"mpcrm/internal/cli"
	"mpcrm/internal/postgres"
	"mpcrm/internal/redis"
)

const (
	ready             = "ready"
	paused            = "maintenance"
	migrationRequired = "migration_required"
	migrationFailed   = "migration_failed"
	startPending      = "start_pending"
	drainFailed       = "maintenance_failed"
)

// The private socket and its instance lock outlive these resources.
type services struct {
	providers []CommandProvider
	quiesce   func(context.Context) error
	cleanup   func(context.Context) error
	watch     func(func())
}

// Stop admission and background work immediately. The data clients remain
// available to already admitted CLI commands until they finish.
func (s *services) stop(ctx context.Context, idle <-chan struct{}) error {
	var err error
	if s != nil && s.quiesce != nil {
		err = s.quiesce(ctx)
	}
	if idle != nil {
		<-idle
	}
	if s != nil && s.cleanup != nil {
		err = errors.Join(err, s.cleanup(ctx))
	}
	return err
}

type operatorActions struct {
	pause   func(bool) error
	launch  func(context.Context) (*services, error)
	needed  func(context.Context) (bool, error)
	migrate func(context.Context, io.Writer) error
	clear   func(context.Context) (redis.CacheClearResult, error)
}

func operatorCommands(handle func(*cobra.Command) error) []*cobra.Command {
	command := func(name, description string) *cobra.Command {
		return &cobra.Command{Use: name, Short: description, Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error { return handle(cmd) }}
	}
	maintenance := &cobra.Command{Use: "maintenance", Short: "Pause or resume the application while keeping operator control"}
	maintenance.AddCommand(
		command("enter", "Drain application traffic and stop workers and data connections"),
		command("leave", "Verify the installation and resume service"),
		command("settings-snapshot", "Return encrypted accepted settings for the backup tool in NDJSON mode"),
	)
	migrate := command("migrate", "Apply pending installation changes while the application is offline")
	migrate.Flags().Bool("start", false, "Start after migration unless an operator requested maintenance")
	migrate.AddCommand(command("status", "Check for pending installation changes without applying them"))
	cache := &cobra.Command{Use: "cache", Short: "Manage disposable cache entries"}
	cache.AddCommand(command("clear", "Clear this installation's session, preference and catalog caches during maintenance"))
	return []*cobra.Command{maintenance, migrate, cache}
}

func operatorError(code, message string, cause error) error {
	if cause != nil {
		var known *cli.CommandError
		switch {
		case errors.As(postgres.CommandFailure(redis.CommandFailure(cause)), &known):
			message += " " + known.Message
		case requiresMigration(cause):
			message += " Migration required. Run mpcrm migrate."
		case errors.Is(cause, context.DeadlineExceeded):
			message += " Operation timed out."
		default:
			log.Printf("%s: %v", code, cause)
			message += " Check server logs."
		}
	}
	return &cli.CommandError{Code: code, Message: message, ExitCode: 1}
}

func pausedError(state string) error {
	return &cli.CommandError{Code: "APPLICATION_PAUSED", Message: fmt.Sprintf("Application services are unavailable (%s). Check mpcrm status.", state), ExitCode: 1}
}

func (a *App) setState(state string, err error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.state = state
	a.lastError = ""
	if err != nil {
		a.lastError = err.Error()
	}
}

// Status and shutdown remain callable during an operation. Never queue a
// second administrative action that might resume work after a backup begins.
func (a *App) operate(cmd *cobra.Command) error {
	if allowed, _ := cmd.Context().Value(lifecycleRequestKey{}).(bool); !allowed {
		return errors.New("operator command unavailable")
	}
	if !a.admin.TryLock() {
		return &cli.CommandError{Code: "OPERATION_IN_PROGRESS", Message: "Another operator command is in progress.", ExitCode: 1}
	}
	defer a.admin.Unlock()
	if a.control == nil {
		return errors.New("operator command unavailable")
	}
	a.mu.Lock()
	state, stopping := a.state, !a.deadline.IsZero()
	a.mu.Unlock()
	if stopping {
		return operatorError("APPLICATION_STOPPING", "Application is stopping.", nil)
	}
	if state == ready && cmd.Name() == "leave" {
		return operatorError("APPLICATION_RUNNING", "Application is already running.", nil)
	}
	if state == ready && (cmd.Name() == "clear" || cmd.Name() == "migrate" || cmd.Name() == "settings-snapshot") {
		return operatorError("APPLICATION_RUNNING", "Run mpcrm maintenance enter before this operation.", nil)
	}
	switch cmd.Name() {
	case "enter":
		if state != paused {
			if state == drainFailed {
				return pausedError(state)
			}
			if err := a.enterMaintenance(state); err != nil {
				return err
			}
		}
	case "leave":
		if state != paused && state != startPending {
			return pausedError(state)
		}
		if err := a.resume(state); err != nil {
			return err
		}
	case "settings-snapshot":
		if state != paused || a.settings == nil {
			return pausedError(state)
		}
		data, err := a.settings.Snapshot()
		if err != nil {
			return operatorError("SETTINGS_SNAPSHOT_FAILED", "Check the accepted settings and their original key.", nil)
		}
		return cli.SetResult(cmd.Context(), map[string][]byte{"accepted": data})
	case "clear":
		if state != paused {
			return pausedError(state)
		}
		a.setState("clearing_cache", nil)
		result, err := a.control.clear(cmd.Context())
		if err != nil {
			err = operatorError("CACHE_CLEAR_FAILED", fmt.Sprintf("Cache clear interrupted after %d session, %d preference and %d catalog entries. Retry mpcrm cache clear.", result.Sessions, result.Preferences, result.Catalogs), err)
		}
		a.setState(paused, err)
		if err != nil {
			return err
		}
		if _, err = fmt.Fprintf(cmd.OutOrStdout(), "Cleared %d session, %d preference and %d catalog entries. Drafts retained.\n", result.Sessions, result.Preferences, result.Catalogs); err != nil {
			return err
		}
		return cli.SetResult(cmd.Context(), result)
	case "status":
		if state == drainFailed {
			return pausedError(state)
		}
		required, err := a.control.needed(cmd.Context())
		if err != nil {
			return operatorError("MIGRATION_CHECK_FAILED", "Cannot verify the installation.", err)
		}
		message := "current"
		if required {
			message = "required"
		}
		if _, err = fmt.Fprintln(cmd.OutOrStdout(), message); err != nil {
			return err
		}
		return cli.SetResult(cmd.Context(), map[string]bool{"required": required})
	case "migrate":
		start, err := cmd.Flags().GetBool("start")
		if err != nil {
			return err
		}
		if state == drainFailed || state == paused && start {
			return pausedError(state)
		}
		a.setState("migrating", nil)
		// Once started, finish or roll back independently of a lost CLI client.
		if err = a.control.migrate(a.ordinary, cmd.OutOrStdout()); err != nil {
			next := migrationFailed
			if state == paused {
				next = paused
			}
			err = operatorError("MIGRATION_FAILED", "Migration failed. Correct the cause, then retry mpcrm migrate.", err)
			a.setState(next, err)
			return err
		}
		if state == paused {
			a.setState(paused, nil)
		} else if start {
			if err = a.resume(startPending); err != nil {
				return err
			}
		} else {
			a.setState(startPending, nil)
		}
	default:
		return errors.New("unknown operator command")
	}
	return a.status(cmd)
}

func (a *App) enterMaintenance(previous string) error {
	a.setState("draining", nil)
	if err := a.control.pause(true); err != nil {
		err = operatorError("MAINTENANCE_FAILED", "Cannot persist maintenance. Check state directory permissions. Do not start a backup.", err)
		a.setState(previous, err)
		return err
	}
	a.mu.Lock()
	old, idle := a.services, a.drained
	a.mu.Unlock()
	// A CLI disconnect must never interrupt the drain. The operator can
	// reconnect and inspect status. A failed drain is never safe for backup.
	// Shutdown has its own outer deadline. Its cancellation of ordinary
	// commands must not abandon the cleanup that owns these services.
	if err := old.stop(context.WithoutCancel(a.ordinary), idle); err != nil {
		a.mu.Lock()
		a.services = nil
		a.mu.Unlock()
		err = operatorError("MAINTENANCE_FAILED", "Maintenance incomplete. Do not start a backup. Restart the daemon and verify mpcrm status.", err)
		a.setState(drainFailed, err)
		return err
	}
	a.mu.Lock()
	a.services = nil
	a.state = paused
	a.mu.Unlock()
	return nil
}

func (a *App) resume(previous string) error {
	a.setState("starting", nil)
	var runtime *services
	var err error
	// Do not admit traffic or start workers if the persistent hold cannot
	// be lifted. A failed directory sync can still have removed the marker.
	if previous == paused {
		err = a.control.pause(false)
	}
	if err == nil {
		runtime, err = a.control.launch(a.ordinary)
	}
	if err != nil {
		if previous == paused {
			if restore := a.control.pause(true); restore != nil {
				previous = drainFailed
				err = errors.Join(err, restore)
			}
		}
		if previous == drainFailed {
			err = operatorError("MAINTENANCE_FAILED", "Cannot persist maintenance. Do not start a backup. Correct state directory access before restarting and verify the pause.", err)
		} else {
			err = operatorError("RESUME_FAILED", "Startup failed. Check mpcrm migrate status and retry mpcrm maintenance leave.", err)
		}
		a.setState(previous, err)
		return err
	}
	a.attach(runtime)
	return nil
}

func (a *App) attach(runtime *services) {
	a.mu.Lock()
	a.services = runtime
	a.state = ready
	a.lastError = ""
	a.mu.Unlock()
	if runtime.watch != nil {
		runtime.watch(func() {
			a.mu.Lock()
			current := a.services == runtime
			a.mu.Unlock()
			if current {
				a.requestShutdown()
			}
		})
	}
}
