package cli

import (
	"context"
	"os"
	"os/signal"
	"syscall"
)

type interruption struct{ signal os.Signal }

func (i interruption) Error() string { return i.signal.String() }

// Preserve the signal as the cancellation cause so clients can report its exit code.
func commandContext() (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancelCause(context.Background())
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	go func() {
		select {
		case sig := <-signals:
			cancel(interruption{sig})
		case <-ctx.Done():
		}
	}()
	return ctx, func() {
		signal.Stop(signals)
		cancel(nil)
	}
}

func clientExitCode(ctx context.Context, err error) int {
	if err == nil {
		return 0
	}
	if sig, ok := context.Cause(ctx).(interruption); ok {
		if sig.signal == syscall.SIGTERM {
			return 143
		}
		return 130
	}
	return ExitCode(err)
}
