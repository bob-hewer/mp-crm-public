// Package diagnostic implements operator diagnostics without external dependencies.
package diagnostic

import (
	"context"
	"time"
)

type EchoOptions struct {
	Text       string
	Count      int
	IntervalMs int
}

type Service struct{}

// Echo delivers each item before waiting for the next one.
func (Service) Echo(ctx context.Context, options EchoOptions, emit func(index int, text string) error) error {
	for i := 1; i <= options.Count; i++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		if i > 1 && options.IntervalMs > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(options.IntervalMs) * time.Millisecond):
			}
		}
		if err := emit(i, options.Text); err != nil {
			return err
		}
	}
	return nil
}
