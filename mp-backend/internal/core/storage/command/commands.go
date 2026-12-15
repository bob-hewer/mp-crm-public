// Package command defines the storage status command independently of the CLI transport.
package command

import (
	"context"
	"errors"
	"fmt"
	"io"

	"mpcrm/internal/core/storage"
)

// Validate accepts either all purposes or one named purpose.
func Validate(args []string) error {
	if len(args) > 1 || (len(args) == 1 && !storage.ValidPurpose(args[0])) {
		return errors.New("expected one of files, backups or logs")
	}
	return nil
}

type Result struct {
	Purposes []storage.PurposeStatus `json:"purposes"`
}

// Status writes the human-readable report and returns the same observations for structured output.
func Status(ctx context.Context, s *storage.Service, out io.Writer, args []string) (Result, error) {
	if err := Validate(args); err != nil {
		return Result{}, err
	}
	var purpose string
	if len(args) > 0 {
		purpose = args[0]
	}
	items, err := s.Status(ctx, purpose)
	if err != nil {
		return Result{}, storage.ErrUnavailable
	}
	for _, i := range items {
		if _, err = fmt.Fprintf(out, "%s  primary=%s  replica=%s\n", i.Purpose, describeConnection(i.Primary), describeConnection(i.Replica)); err != nil {
			return Result{}, err
		}
	}
	return Result{Purposes: items}, nil
}

func describeConnection(c *storage.ConnectionStatus) string {
	if c == nil {
		return "not configured"
	}
	return fmt.Sprintf("%s (%s), %s, reachable=%t, pending copies=%d", c.ID, c.Type, c.Health, c.Reachable, c.PendingCopies)
}
